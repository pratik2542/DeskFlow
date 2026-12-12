'use strict';

const path = require('path');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  desktopCapturer,
  systemPreferences,
  shell,
  powerSaveBlocker,
  nativeImage,
  clipboard,
  session,
  utilityProcess,
  MessageChannelMain,
} = require('electron');

const { ConfigStore } = require('./config');
const { InputDriver } = require('./input-driver');
const { ClipboardSync } = require('./clipboard-sync');
const { LanBridge, getLocalIPv4Addresses } = require('./lan-server');
const {
  createChallengeNonce,
  signChallenge,
  verifyChallenge,
  hashPassword,
  mapNormalizedPointToDisplay,
  formatDeviceId,
} = require('../common/protocol');

let mainWindow = null;
let tray = null;
let configStore = null;
let inputDriver = null;
let windowsInputProcess = null;
let clipboardSync = null;
let lanBridge = null;
let powerSaveId = null;
let isQuitting = false;

// Cache display bounds by displayId so fast mouse moves never hit IPC display lookup overhead
let cachedDisplays = [];
let activeDisplayBounds = null;
let pendingCaptureSourceId = null;

if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}

function refreshDisplaysCache() {
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  cachedDisplays = displays.map((d, idx) => ({
    id: String(d.id),
    index: idx + 1,
    label: d.label || `Display ${idx + 1}`,
    isPrimary: d.id === primary.id,
    bounds: d.bounds,
    inputBounds: process.platform === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds,
    scaleFactor: d.scaleFactor || 1,
    size: d.size,
  }));
  if (!activeDisplayBounds && cachedDisplays.length > 0) {
    const p = cachedDisplays.find((d) => d.isPrimary) || cachedDisplays[0];
    activeDisplayBounds = p.bounds;
  }
  if (windowsInputProcess) {
    windowsInputProcess.postMessage({ type: 'displays', displays: getInputDisplays() });
  }
  return cachedDisplays;
}

function getInputDisplays() {
  return cachedDisplays.map((d) => ({ id: d.id, isPrimary: d.isPrimary, bounds: d.inputBounds }));
}

function createTrayIcon() {
  // Clean 18x18 DeskFlow template SVG icon encoded as data URL
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2.5"/><path d="M8 21h8"/><path d="M12 17v4"/><path d="M8 10l4-3 4 3-4 3z" fill="white" stroke="none"/></svg>`;
  const img = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
  if (process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

function createWindow() {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const winWidth = Math.min(1160, Math.max(760, workArea.width - 40));
  const winHeight = Math.min(800, Math.max(580, workArea.height - 40));

  mainWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    minWidth: 720,
    minHeight: 540,
    title: 'DeskFlow',
    backgroundColor: '#0b0e14',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // Critical: keep WebRTC host streaming & heartbeats full-speed in background!
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.on('close', (ev) => {
    const cfg = configStore.getPublicConfig();
    if (!isQuitting && cfg.minimizeToTray && tray) {
      ev.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function updateTrayMenu() {
  if (!tray || !configStore) return;
  const cfg = configStore.getPublicConfig();
  const formattedId = formatDeviceId(cfg.deviceId);
  const menu = Menu.buildFromTemplate([
    { label: `DeskFlow ID: ${formattedId}`, enabled: false },
    {
      label: `Unattended Access: ${cfg.unattendedEnabled ? 'Enabled' : 'Disabled'}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Open DeskFlow',
      click: () => {
        if (!mainWindow) createWindow();
        mainWindow.show();
        mainWindow.focus();
      },
    },
    {
      label: 'Copy My ID',
      click: () => clipboard.writeText(formattedId),
    },
    { type: 'separator' },
    {
      label: 'Quit DeskFlow',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    tray = new Tray(createTrayIcon());
    tray.setToolTip('DeskFlow — Remote Desktop');
    tray.on('click', () => {
      if (!mainWindow) createWindow();
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
      }
    });
    updateTrayMenu();
  } catch (err) {
    console.warn('[DeskFlow] Tray init skipped:', err.message);
  }
}

function registerIpc() {
  ipcMain.handle('config:get', () => ({
    ...configStore.getPublicConfig(),
    appVersion: app.getVersion(),
  }));

  ipcMain.handle('system:prepare-capture', (_ev, sourceId) => {
    pendingCaptureSourceId = sourceId || null;
    return true;
  });

  ipcMain.handle('config:update', (_ev, patch) => {
    const updated = configStore.update(patch);
    if ('openAtLogin' in patch && (process.platform === 'darwin' || process.platform === 'win32')) {
      try {
        app.setLoginItemSettings({ openAtLogin: Boolean(updated.openAtLogin) });
      } catch {
        // ignore in unsigned dev environments if restricted
      }
    }
    updateTrayMenu();
    return updated;
  });

  ipcMain.handle('config:set-password', (_ev, password) => {
    const updated = configStore.setUnattendedPassword(password);
    updateTrayMenu();
    return updated;
  });

  ipcMain.handle('config:save-desk', (_ev, entry) => configStore.saveDesk(entry));
  ipcMain.handle('config:remove-desk', (_ev, target) => configStore.removeDesk(target));
  ipcMain.handle('config:get-desk-password', (_ev, target) => configStore.getDeskPassword(target));

  // Challenge-response auth helpers
  ipcMain.handle('auth:create-challenge', () => {
    const secrets = configStore.getPasswordSecrets();
    return {
      nonce: createChallengeNonce(),
      salt: secrets.salt,
      alg: secrets.alg,
    };
  });

  ipcMain.handle('auth:verify-response', (_ev, { nonce, signature }) => {
    const secrets = configStore.getPasswordSecrets();
    if (!secrets.hash) return false;
    return verifyChallenge(nonce, secrets.hash, signature);
  });

  ipcMain.handle('auth:sign-challenge', (_ev, { nonce, salt, password, alg }) => {
    if (!nonce || !salt || !password) return '';
    const derived = hashPassword(password, salt, alg || 'pbkdf2');
    return signChallenge(nonce, derived);
  });

  // Permissions check (macOS requires Screen Recording + Accessibility)
  ipcMain.handle('system:get-permissions', async () => {
    if (process.platform !== 'darwin') {
      return { screen: 'granted', accessibility: true };
    }
    const screenStatus = systemPreferences.getMediaAccessStatus('screen');
    const ax = await inputDriver.checkAccessibility(false);
    return {
      screen: screenStatus, // 'granted' | 'denied' | 'not-determined' | 'restricted'
      accessibility: Boolean(ax.accessibility),
    };
  });

  ipcMain.handle('system:request-permissions', async (_ev, kind) => {
    if (process.platform !== 'darwin') return { ok: true };
    if (kind === 'accessibility') {
      await inputDriver.checkAccessibility(true);
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    } else if (kind === 'screen') {
      // Trigger Electron desktopCapturer once so macOS registers the app in Screen Recording list
      try {
        await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
      } catch {
        // ignore
      }
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    }
    return { ok: true };
  });

  // Displays + desktopCapturer sources
  ipcMain.handle('system:get-displays', async () => {
    const displays = refreshDisplaysCache();
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 320, height: 180 },
    });

    const mapped = displays.map((d, idx) => {
      const match =
        sources.find((s) => String(s.display_id) === String(d.id)) ||
        sources[idx] ||
        sources[0];
      return {
        ...d,
        physicalSize: {
          width: Math.round(d.size.width * (d.scaleFactor || 1)),
          height: Math.round(d.size.height * (d.scaleFactor || 1)),
        },
        sourceId: match ? match.id : null,
        sourceName: match ? match.name : d.label,
        thumbnailDataUrl: match && match.thumbnail ? match.thumbnail.toDataURL() : '',
      };
    });

    return mapped;
  });

  ipcMain.handle('system:get-lan-state', () => {
    const cfg = configStore.getPublicConfig();
    return {
      ips: getLocalIPv4Addresses(),
      port: cfg.lanPort,
      peers: lanBridge ? lanBridge.getPeers() : [],
    };
  });

  ipcMain.handle('power:set-active-session', (_ev, active) => {
    const cfg = configStore.getPublicConfig();
    if (active && cfg.preventSleepDuringSession) {
      if (powerSaveId === null || !powerSaveBlocker.isStarted(powerSaveId)) {
        powerSaveId = powerSaveBlocker.start('prevent-display-sleep');
      }
    } else if (!active && powerSaveId !== null) {
      if (powerSaveBlocker.isStarted(powerSaveId)) {
        powerSaveBlocker.stop(powerSaveId);
      }
      powerSaveId = null;
    }
    return { active: powerSaveId !== null };
  });

  ipcMain.on('input:connect', (ev) => {
    if (process.platform !== 'win32') return;
    if (ev.sender !== mainWindow?.webContents || ev.senderFrame !== ev.sender.mainFrame) return;
    if (!windowsInputProcess) {
      console.error('[InputDriver] Windows input process unavailable');
      ev.sender.send('input:error', 'Windows input process unavailable. Restart DeskFlow.');
      return;
    }
    const { port1, port2 } = new MessageChannelMain();
    windowsInputProcess.postMessage({ type: 'connect', displays: getInputDisplays() }, [port1]);
    ev.sender.postMessage('input:port', null, [port2]);
  });

  // Windows uses a direct renderer-to-utility port, not this UI-thread route.
  ipcMain.on('input:dispatch', (_ev, cmd) => {
    if (!cmd || !inputDriver) return;

    if (cmd.displayId) {
      const found = cachedDisplays.find((d) => String(d.id) === String(cmd.displayId));
      if (found) activeDisplayBounds = found.bounds;
    }
    const bounds = activeDisplayBounds || (cachedDisplays[0] && cachedDisplays[0].bounds) || {
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    };

    const toHostPoint = (nx, ny) => {
      return mapNormalizedPointToDisplay(nx, ny, bounds);
    };

    switch (cmd.t) {
      case 'move': {
        const pt = toHostPoint(cmd.nx, cmd.ny);
        inputDriver.moveMouse(pt.x, pt.y);
        break;
      }
      case 'down':
      case 'up': {
        const pt = toHostPoint(cmd.nx, cmd.ny);
        inputDriver.mouseButton(pt.x, pt.y, cmd.btn ?? 0, cmd.t === 'down');
        break;
      }
      case 'wheel': {
        inputDriver.wheel(cmd.dx, cmd.dy);
        break;
      }
      case 'key': {
        inputDriver.keyEvent({
          code: cmd.code,
          down: cmd.down,
          mods: cmd.mods,
          key: cmd.key,
        });
        break;
      }
      default:
        break;
    }
  });

  ipcMain.on('input:release-all', () => {
    if (inputDriver) inputDriver.releaseAll();
  });

  ipcMain.handle('clipboard:start', () => {
    clipboardSync.start();
    return true;
  });

  ipcMain.handle('clipboard:stop', () => {
    clipboardSync.stop();
    return true;
  });

  ipcMain.on('clipboard:write', (_ev, text) => {
    if (clipboardSync) clipboardSync.applyRemote(text);
    else if (typeof text === 'string') clipboard.writeText(text);
  });

  ipcMain.on('lan:reply', (_ev, { clientId, payload }) => {
    if (lanBridge) {
      lanBridge.sendToLanClient(clientId, payload);
    }
  });

  ipcMain.on('window:focus', () => {
    if (!mainWindow) createWindow();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });

  ipcMain.on('window:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.blur();
      mainWindow.minimize();
    }
  });

  ipcMain.handle('system:relaunch-admin', async () => {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
    const { spawn } = require('child_process');
    const exePath = process.execPath;
    const args = process.defaultApp ? [path.resolve(__dirname, '..', '..')] : [];
    const argList = args.length > 0 ? ` -ArgumentList '${args[0].replace(/'/g, "''")}'` : '';
    const cmd = `Start-Process -FilePath '${exePath.replace(/'/g, "''")}'${argList} -Verb RunAs`;
    const psExe = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : 'powershell.exe';

    // Free the LAN port and the single-instance lock BEFORE elevating so the
    // elevated instance can take over cleanly. Start-Process -Verb RunAs exits
    // non-zero when the user declines the UAC prompt, so the handoff only
    // happens after a confirmed launch.
    if (lanBridge) lanBridge.stop();
    app.releaseSingleInstanceLock();

    const exitCode = await new Promise((resolve) => {
      const ps = spawn(psExe, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        stdio: 'ignore',
        windowsHide: true,
      });
      ps.on('error', () => resolve(-1));
      ps.on('exit', (code) => resolve(code ?? -1));
    });

    if (exitCode === 0) {
      isQuitting = true;
      app.quit();
      return { ok: true };
    }

    // Elevation declined or failed: restore this instance's lock and server.
    app.requestSingleInstanceLock();
    if (lanBridge) lanBridge.start();
    return { ok: false, error: 'Administrator elevation was declined.' };
  });
}

// Keep app single-instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    configStore = new ConfigStore(app.getPath('userData'));
    if (process.platform === 'win32') {
      const helper = utilityProcess.fork(path.join(__dirname, 'windows-input-process.js'), [], {
        serviceName: 'DeskFlow Input',
      });
      windowsInputProcess = helper;
      helper.on('exit', (code) => {
        if (!isQuitting) {
          console.error(`[InputDriver] Windows input process exited unexpectedly (${code})`);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('input:error', 'Windows input process stopped. Restart DeskFlow.');
          }
        }
        if (windowsInputProcess === helper) windowsInputProcess = null;
      });
    } else {
      inputDriver = new InputDriver();
      inputDriver.start();
    }
    refreshDisplaysCache();

    clipboardSync = new ClipboardSync((text) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('clipboard:changed', text);
      }
    });

    lanBridge = new LanBridge({
      port: configStore.getPublicConfig().lanPort,
      getDeviceInfo: () => configStore.getPublicConfig(),
      onHostMessage: (msg) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('lan:message', msg);
        }
      },
    });
    lanBridge.start();

    registerIpc();

    if (session && session.defaultSession && typeof session.defaultSession.setDisplayMediaRequestHandler === 'function') {
      session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen'] });
          const match =
            (pendingCaptureSourceId && sources.find((s) => s.id === pendingCaptureSourceId)) ||
            sources[0];
          callback(match ? { video: match } : {});
        } catch {
          callback({});
        }
      });
    }

    createWindow();
    createTray();

    screen.on('display-added', refreshDisplaysCache);
    screen.on('display-removed', refreshDisplaysCache);
    screen.on('display-metrics-changed', refreshDisplaysCache);
  });

  app.on('before-quit', (ev) => {
    isQuitting = true;
    if (clipboardSync) clipboardSync.stop();
    if (lanBridge) lanBridge.stop();
    if (inputDriver) inputDriver.stop();
    if (windowsInputProcess) {
      ev.preventDefault();
      const helper = windowsInputProcess;
      windowsInputProcess = null;
      const timeout = setTimeout(() => {
        console.error('[InputDriver] Input process did not stop in time; terminating it');
        helper.kill();
      }, 2000);
      helper.once('exit', () => {
        clearTimeout(timeout);
        app.quit();
      });
      helper.postMessage({ type: 'stop' });
    }
    if (powerSaveId !== null && powerSaveBlocker.isStarted(powerSaveId)) {
      powerSaveBlocker.stop(powerSaveId);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && isQuitting) {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (!mainWindow) createWindow();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}
