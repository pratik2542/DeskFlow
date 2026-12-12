'use strict';

(() => {
  document.documentElement.dataset.platform = window.deskflow.platform;

  let config = null;
  let signalingWs = null;
  let signalingState = 'connecting';
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let backoffMs = 1000;

  // DOM references
  const dashboardView = document.getElementById('dashboard-view');
  const sessionView = document.getElementById('session-view');
  const signalingPill = document.getElementById('signaling-pill');
  const signalingStatusText = document.getElementById('signaling-status-text');

  const myDeviceIdEl = document.getElementById('my-device-id');
  const myDeviceNameEl = document.getElementById('my-device-name');
  const myLanIpsEl = document.getElementById('my-lan-ips');
  const myPhoneUrlEl = document.getElementById('my-phone-url');
  const btnCopyId = document.getElementById('btn-copy-id');

  const toggleUnattended = document.getElementById('toggle-unattended');
  const passwordStatusText = document.getElementById('password-status-text');
  const btnSetPassword = document.getElementById('btn-set-password');

  const permissionsPanel = document.getElementById('permissions-panel');
  const btnPermScreen = document.getElementById('btn-perm-screen');
  const btnPermAx = document.getElementById('btn-perm-ax');

  const hostSessionBadge = document.getElementById('host-session-badge');
  const activeHostBanner = document.getElementById('active-host-banner');
  const activeHostPeer = document.getElementById('active-host-peer');
  const btnStopHosting = document.getElementById('btn-stop-hosting');

  const connectForm = document.getElementById('connect-form');
  const remoteAddressInput = document.getElementById('remote-address-input');
  const btnConnectInteractive = document.getElementById('btn-connect-interactive');
  const connectErrorMsg = document.getElementById('connect-error-msg');
  const lanPeersList = document.getElementById('lan-peers-list');
  const savedDesksList = document.getElementById('saved-desks-list');

  // Session toolbar & stage
  const sessionPeerLabel = document.getElementById('session-peer-label');
  const sessionTransportBadge = document.getElementById('session-transport-badge');
  const sessionMetrics = document.getElementById('session-metrics');
  const selectMonitor = document.getElementById('select-monitor');
  const selectQuality = document.getElementById('select-quality');
  const selectScale = document.getElementById('select-scale');
  const btnViewOnly = document.getElementById('btn-view-only');
  const btnCursorMode = document.getElementById('btn-cursor-mode');
  const btnClipboardToggle = document.getElementById('btn-clipboard-toggle');
  const appVersionBadge = document.getElementById('app-version-badge');
  const btnMinimizeHost = document.getElementById('btn-minimize-host');
  const winAdminBox = document.getElementById('win-admin-box');
  const btnRelaunchAdmin = document.getElementById('btn-relaunch-admin');
  const btnReleaseKeys = document.getElementById('btn-release-keys');
  const btnFullscreen = document.getElementById('btn-fullscreen');
  const btnDisconnectSession = document.getElementById('btn-disconnect-session');
  const videoStage = document.getElementById('video-stage');
  const remoteVideo = document.getElementById('remote-video');
  const relayCanvas = document.getElementById('relay-canvas');
  const sessionOverlay = document.getElementById('session-overlay');
  const overlayTitle = document.getElementById('overlay-title');
  const overlaySubtitle = document.getElementById('overlay-subtitle');
  const btnCancelReconnect = document.getElementById('btn-cancel-reconnect');

  // Native Modal Dialogs
  const passwordDialog = document.getElementById('password-dialog');
  const passwordDialogDesc = document.getElementById('password-dialog-desc');
  const remotePasswordInput = document.getElementById('remote-password-input');
  const savePasswordCheckbox = document.getElementById('save-password-checkbox');

  const setPasswordDialog = document.getElementById('set-password-dialog');
  const newUnattendedPassword = document.getElementById('new-unattended-password');

  const incomingDialog = document.getElementById('incoming-dialog');
  const incomingDialogDesc = document.getElementById('incoming-dialog-desc');
  const allowInputCheckbox = document.getElementById('allow-input-checkbox');
  const allowClipboardCheckbox = document.getElementById('allow-clipboard-checkbox');

  const settingsDialog = document.getElementById('settings-dialog');
  const btnOpenSettings = document.getElementById('btn-open-settings');
  const btnTheme = document.getElementById('btn-theme');

  function formatId(digits) {
    const clean = String(digits || '').replace(/\D+/g, '');
    return clean.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
  }

  function parseAddress(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
      return { mode: 'lan', wsUrl: trimmed, label: trimmed };
    }
    const looksLikeHost = trimmed.includes('.') || trimmed.includes(':') || /^[a-zA-Z]/.test(trimmed);
    if (looksLikeHost) {
      const hasPort = /:\d+$/.test(trimmed);
      const hostPort = hasPort ? trimmed : `${trimmed}:${config?.lanPort || 47770}`;
      return { mode: 'lan', wsUrl: `ws://${hostPort}`, label: hostPort };
    }
    const digits = trimmed.replace(/\D+/g, '').slice(0, 12);
    if (digits.length >= 6) {
      return { mode: 'signaling', deviceId: digits, label: formatId(digits) };
    }
    return null;
  }

  function setSignalingPill(state, text) {
    signalingState = state;
    signalingPill.className = `status-pill status-${state}`;
    signalingStatusText.textContent = text;
  }

  function sendSignal(msg) {
    if (msg._lanClientId) {
      const { _lanClientId, ...clean } = msg;
      window.deskflow.sendLanReply(_lanClientId, clean);
      return;
    }
    if (signalingWs && signalingWs.readyState === WebSocket.OPEN) {
      signalingWs.send(JSON.stringify(msg));
    }
  }

  function connectSignaling() {
    clearTimeout(reconnectTimer);
    clearInterval(heartbeatTimer);

    if (signalingWs) {
      try {
        signalingWs.close();
      } catch {
        // ignore
      }
      signalingWs = null;
    }

    const url = ((config && config.signalingUrl) || '').trim();
    if (!url) {
      setSignalingPill('online', 'LAN Ready');
      return;
    }

    setSignalingPill('connecting', 'Connecting Cloud...');
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      setSignalingPill('offline', 'Invalid Server URL');
      return;
    }
    signalingWs = ws;

    ws.onopen = () => {
      backoffMs = 1000;
      ws.send(
        JSON.stringify({
          type: 'register',
          deviceId: config.deviceId,
          name: config.deviceName,
          platform: window.deskflow.platform,
          unattendedEnabled: config.unattendedEnabled,
          serverSecret: config.serverSecret || '',
        })
      );

      // Keepalive heartbeat every 20s prevents proxies/NAT from dropping idle connections
      heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat' }));
        }
      }, 20000);
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || !msg.type) return;

      if (msg.type === 'registered') {
        setSignalingPill('online', 'Cloud + LAN Ready');
        return;
      }
      if (msg.type === 'register-error') {
        setSignalingPill('offline', msg.message || 'Auth Error');
        return;
      }
      if (msg.type === 'heartbeat-ack') return;

      // Route to host or viewer
      if (
        msg.type === 'connect-request' ||
        msg.type === 'auth-response' ||
        msg.type === 'webrtc-offer' ||
        msg.type === 'relay-mode'
      ) {
        host.handleSignal(msg);
      } else if (
        msg.type === 'auth-challenge' ||
        msg.type === 'connect-accept' ||
        msg.type === 'connect-reject' ||
        msg.type === 'connect-error' ||
        msg.type === 'webrtc-answer' ||
        msg.type === 'relay-frame'
      ) {
        viewer.handleSignal(msg);
      } else if (msg.type === 'webrtc-ice' || msg.type === 'relay-control' || msg.type === 'session-end') {
        host.handleSignal(msg);
        viewer.handleSignal(msg);
      }
    };

    ws.onclose = () => {
      clearInterval(heartbeatTimer);
      if (signalingWs === ws) {
        // Don't nag with "Reconnecting..." if user never configured a remote server
        if (url === 'ws://localhost:8787') {
          setSignalingPill('online', 'LAN Ready');
          return;
        }
        setSignalingPill('offline', 'LAN Ready · Cloud Offline');
        reconnectTimer = setTimeout(connectSignaling, backoffMs);
        backoffMs = Math.min(15000, Math.round(backoffMs * 1.6));
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  // Host & Viewer instances
  const host = new window.DeskFlowHost({
    getConfig: () => config,
    sendSignal,
    onInteractivePrompt: ({ fromId, fromName, fromPlatform }) => {
      return new Promise((resolve) => {
        incomingDialogDesc.textContent = `${fromName} (${formatId(fromId)}, ${fromPlatform}) wants to connect to this computer.`;
        allowInputCheckbox.checked = true;
        allowClipboardCheckbox.checked = true;

        const onClose = () => {
          const val = incomingDialog.returnValue;
          incomingDialog.returnValue = '';
          resolve({
            accepted: val === 'accept',
            allowInput: allowInputCheckbox.checked,
            allowClipboard: allowClipboardCheckbox.checked,
          });
        };

        incomingDialog.addEventListener('close', onClose, { once: true });
        incomingDialog.showModal();
      });
    },
    onHostStateChange: ({ active, peerLabel }) => {
      hostSessionBadge.hidden = !active;
      activeHostBanner.hidden = !active;
      activeHostPeer.textContent = active ? `Connected: ${peerLabel}` : '';
    },
  });

  const viewer = new window.DeskFlowViewer({
    videoEl: remoteVideo,
    canvasEl: relayCanvas,
    stageEl: videoStage,
    getConfig: () => config,
    sendSignal,
    onRequestPassword: ({ hostName, errorText }) => {
      return new Promise((resolve) => {
        passwordDialogDesc.textContent = errorText || `Enter the unattended access password for ${hostName}.`;
        remotePasswordInput.value = '';
        savePasswordCheckbox.checked = true;

        const onClose = () => {
          const val = passwordDialog.returnValue;
          passwordDialog.returnValue = '';
          if (val === 'connect' && remotePasswordInput.value) {
            resolve({
              password: remotePasswordInput.value,
              save: savePasswordCheckbox.checked,
            });
          } else {
            resolve(null);
          }
        };

        passwordDialog.addEventListener('close', onClose, { once: true });
        passwordDialog.showModal();
      });
    },
    onStatusUpdate: (update) => {
      if (update.phase === 'connecting' || update.phase === 'reconnecting') {
        dashboardView.hidden = true;
        sessionView.hidden = false;
        sessionOverlay.hidden = false;
        overlayTitle.textContent = update.title;
        overlaySubtitle.textContent = update.subtitle;
        if (update.peerLabel) sessionPeerLabel.textContent = update.peerLabel;
        if (update.transportLabel) sessionTransportBadge.textContent = update.transportLabel;
      } else if (update.phase === 'connected') {
        dashboardView.hidden = true;
        sessionView.hidden = false;
        sessionOverlay.hidden = true;
        sessionPeerLabel.textContent = update.peerLabel;
        sessionTransportBadge.textContent = update.transportLabel;
        videoStage.focus({ preventScroll: true });
        refreshSavedDesks();
      } else if (update.phase === 'metrics') {
        sessionMetrics.textContent = update.metricsText;
      } else if (update.phase === 'native-status') {
        const notice = document.getElementById('session-native-status');
        notice.textContent = update.message;
        notice.hidden = !update.message;
      }
    },
    onDisplaysUpdate: (displays, activeId) => {
      selectMonitor.innerHTML = '';
      displays.forEach((d) => {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = `Display ${d.index} (${d.size.width}x${d.size.height})`;
        if (String(d.id) === String(activeId)) opt.selected = true;
        selectMonitor.appendChild(opt);
      });
    },
    onSessionEnded: (reason) => {
      const nativeNotice = document.getElementById('session-native-status');
      nativeNotice.hidden = true;
      nativeNotice.textContent = '';
      sessionView.hidden = true;
      sessionOverlay.hidden = true;
      dashboardView.hidden = false;
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      if (reason) {
        connectErrorMsg.textContent = reason;
        connectErrorMsg.hidden = false;
      }
      refreshSavedDesks();
    },
  });

  // Listen to direct LAN WebSocket messages forwarded from main process
  window.deskflow.onLanMessage((msg) => {
    host.handleSignal(msg);
  });

  function renderConfigUI() {
    if (config.appVersion && appVersionBadge) {
      appVersionBadge.textContent = `v${config.appVersion}`;
    }
    myDeviceIdEl.textContent = formatId(config.deviceId);
    myDeviceNameEl.textContent = config.deviceName;
    toggleUnattended.checked = Boolean(config.unattendedEnabled);
    passwordStatusText.textContent = config.hasPassword
      ? config.unattendedEnabled
        ? 'Unattended password active'
        : 'Password saved (toggle off)'
      : 'No password set';
    renderSavedDesks();
  }

  async function refreshSavedDesks() {
    config = await window.deskflow.getConfig();
    renderSavedDesks();
  }

  function renderSavedDesks() {
    savedDesksList.innerHTML = '';
    if (!config.savedDesks || config.savedDesks.length === 0) {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = 'No saved desks yet. Connect to a computer and it will appear here.';
      savedDesksList.appendChild(p);
      return;
    }

    for (const desk of config.savedDesks) {
      const tile = document.createElement('article');
      tile.className = 'desk-tile';

      const head = document.createElement('div');
      head.className = 'desk-tile-head';
      const titleWrap = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'desk-tile-title';
      title.textContent = desk.label;
      const sub = document.createElement('div');
      sub.className = 'desk-tile-sub';
      sub.textContent = desk.target.startsWith('ws://')
        ? desk.target.replace('ws://', '')
        : formatId(desk.target);
      titleWrap.append(title, sub);

      const badge = document.createElement('span');
      badge.className = 'badge badge-neutral';
      badge.textContent = desk.hasSavedPassword ? 'Auto-Auth' : desk.platform || 'Desk';
      head.append(titleWrap, badge);

      const actions = document.createElement('div');
      actions.className = 'desk-tile-actions';

      const btnConn = document.createElement('button');
      btnConn.type = 'button';
      btnConn.className = 'btn-primary btn-compact';
      btnConn.textContent = 'Connect';
      btnConn.addEventListener('click', () => {
        startConnection(desk.target, 'unattended');
      });

      const btnRemove = document.createElement('button');
      btnRemove.type = 'button';
      btnRemove.className = 'btn-secondary btn-compact';
      btnRemove.textContent = 'Remove';
      btnRemove.addEventListener('click', async () => {
        config = await window.deskflow.removeDesk(desk.target);
        renderSavedDesks();
      });

      actions.append(btnConn, btnRemove);
      tile.append(head, actions);
      savedDesksList.appendChild(tile);
    }
  }

  async function refreshLanAndPermissions() {
    const lan = await window.deskflow.getLanState();
    myLanIpsEl.textContent = lan.ips.length > 0 ? `${lan.ips[0]}:${lan.port}` : 'Unavailable';
    myPhoneUrlEl.textContent = lan.ips.length > 0 ? `http://${lan.ips[0]}:${lan.port}` : 'Unavailable';

    lanPeersList.innerHTML = '';
    if (!lan.peers || lan.peers.length === 0) {
      const p = document.createElement('p');
      p.className = 'empty-state';
      p.textContent = 'No other DeskFlow devices detected on your local network right now.';
      lanPeersList.appendChild(p);
    } else {
      for (const peer of lan.peers) {
        const tile = document.createElement('article');
        tile.className = 'desk-tile';

        const head = document.createElement('div');
        head.className = 'desk-tile-head';
        const titleWrap = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'desk-tile-title';
        title.textContent = peer.name;
        const sub = document.createElement('div');
        sub.className = 'desk-tile-sub';
        sub.textContent = `${peer.ip}:${peer.port} · ${formatId(peer.deviceId)}`;
        titleWrap.append(title, sub);

        const badge = document.createElement('span');
        badge.className = 'badge badge-unlimited';
        badge.textContent = 'LAN Ready';
        head.append(titleWrap, badge);

        const actions = document.createElement('div');
        actions.className = 'desk-tile-actions';
        const btnConn = document.createElement('button');
        btnConn.type = 'button';
        btnConn.className = 'btn-primary btn-compact';
        btnConn.textContent = 'Connect Direct';
        btnConn.addEventListener('click', () => {
          startConnection(peer.wsUrl, peer.unattendedEnabled ? 'unattended' : 'interactive');
        });
        actions.appendChild(btnConn);

        tile.append(head, actions);
        lanPeersList.appendChild(tile);
      }
    }

    if (window.deskflow.platform === 'darwin') {
      const perms = await window.deskflow.getPermissions();
      const needsScreen = perms.screen !== 'granted';
      const needsAx = !perms.accessibility;
      permissionsPanel.hidden = !(needsScreen || needsAx);
      btnPermScreen.textContent = needsScreen ? 'Grant' : 'Granted';
      btnPermScreen.disabled = !needsScreen;
      btnPermAx.textContent = needsAx ? 'Grant' : 'Granted';
      btnPermAx.disabled = !needsAx;
    }
  }

  function startConnection(rawTarget, authMode) {
    connectErrorMsg.hidden = true;
    const spec = parseAddress(rawTarget);
    if (!spec) {
      connectErrorMsg.textContent = 'Enter a valid 9-digit DeskFlow ID or LAN IP address.';
      connectErrorMsg.hidden = false;
      return;
    }
    if (spec.mode === 'signaling' && signalingState !== 'online') {
      connectErrorMsg.textContent =
        'Signaling server is offline. Use a LAN IP for same-network direct connection or configure your Signaling Server URL in Settings.';
      connectErrorMsg.hidden = false;
      return;
    }
    viewer.startSession({ targetSpec: spec, authMode });
  }

  // Event bindings
  connectForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    startConnection(remoteAddressInput.value, 'unattended');
  });

  btnConnectInteractive.addEventListener('click', () => {
    startConnection(remoteAddressInput.value, 'interactive');
  });

  btnCopyId.addEventListener('click', () => {
    window.deskflow.copyText(formatId(config.deviceId));
    btnCopyId.textContent = 'Copied';
    setTimeout(() => {
      btnCopyId.textContent = 'Copy';
    }, 1500);
  });

  toggleUnattended.addEventListener('change', async () => {
    if (toggleUnattended.checked && !config.hasPassword) {
      toggleUnattended.checked = false;
      btnSetPassword.click();
      return;
    }
    config = await window.deskflow.updateConfig({ unattendedEnabled: toggleUnattended.checked });
    renderConfigUI();
    connectSignaling();
  });

  btnSetPassword.addEventListener('click', () => {
    newUnattendedPassword.value = '';
    setPasswordDialog.showModal();
  });

  setPasswordDialog.addEventListener('close', async () => {
    const val = setPasswordDialog.returnValue;
    setPasswordDialog.returnValue = '';
    if (val === 'save' && newUnattendedPassword.value.length >= 4) {
      config = await window.deskflow.setUnattendedPassword(newUnattendedPassword.value);
      renderConfigUI();
      connectSignaling();
    } else if (val === 'clear') {
      config = await window.deskflow.setUnattendedPassword('');
      renderConfigUI();
      connectSignaling();
    }
  });

  btnPermScreen.addEventListener('click', () => window.deskflow.requestPermissions('screen'));
  btnPermAx.addEventListener('click', () => window.deskflow.requestPermissions('accessibility'));
  btnStopHosting.addEventListener('click', () => host.closeAll());

  // Settings Modal
  btnOpenSettings.addEventListener('click', () => {
    document.getElementById('setting-device-name').value = config.deviceName || '';
    document.getElementById('setting-signaling-url').value = config.signalingUrl || '';
    document.getElementById('setting-server-secret').value = config.serverSecret || '';
    document.getElementById('setting-turn-url').value = config.turnUrl || '';
    document.getElementById('setting-turn-user').value = config.turnUsername || '';
    document.getElementById('setting-turn-cred').value = config.turnCredential || '';
    document.getElementById('setting-prevent-sleep').checked = Boolean(config.preventSleepDuringSession);
    document.getElementById('setting-minimize-tray').checked = Boolean(config.minimizeToTray);
    document.getElementById('setting-auto-minimize-host').checked = Boolean(config.autoMinimizeHost);
    document.getElementById('setting-open-at-login').checked = Boolean(config.openAtLogin);
    document.getElementById('setting-lan-discovery').checked = Boolean(config.lanDiscoveryEnabled);
    document.getElementById('setting-map-cmd-ctrl').checked = Boolean(config.mapMacCmdToCtrlOnWin);
    settingsDialog.showModal();
  });

  settingsDialog.addEventListener('close', async () => {
    const val = settingsDialog.returnValue;
    settingsDialog.returnValue = '';
    if (val !== 'save') return;

    const prevSig = config.signalingUrl;
    const prevSecret = config.serverSecret;
    const prevName = config.deviceName;

    config = await window.deskflow.updateConfig({
      deviceName: document.getElementById('setting-device-name').value.trim() || config.deviceName,
      signalingUrl: document.getElementById('setting-signaling-url').value.trim(),
      serverSecret: document.getElementById('setting-server-secret').value,
      turnUrl: document.getElementById('setting-turn-url').value.trim(),
      turnUsername: document.getElementById('setting-turn-user').value.trim(),
      turnCredential: document.getElementById('setting-turn-cred').value,
      preventSleepDuringSession: document.getElementById('setting-prevent-sleep').checked,
      minimizeToTray: document.getElementById('setting-minimize-tray').checked,
      autoMinimizeHost: document.getElementById('setting-auto-minimize-host').checked,
      openAtLogin: document.getElementById('setting-open-at-login').checked,
      lanDiscoveryEnabled: document.getElementById('setting-lan-discovery').checked,
      mapMacCmdToCtrlOnWin: document.getElementById('setting-map-cmd-ctrl').checked,
    });
    renderConfigUI();

    if (
      prevSig !== config.signalingUrl ||
      prevSecret !== config.serverSecret ||
      prevName !== config.deviceName
    ) {
      connectSignaling();
    }
  });

  // Theme toggle (follows system by default, allows quick light/dark override)
  btnTheme.addEventListener('click', () => {
    const current = document.documentElement.dataset.theme;
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const next = current ? (current === 'dark' ? 'light' : 'dark') : prefersDark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
  });

  // Session Toolbar Controls
  selectMonitor.addEventListener('change', () => {
    viewer.switchDisplay(selectMonitor.value);
    videoStage.focus({ preventScroll: true });
  });

  selectQuality.addEventListener('change', () => {
    viewer.setQuality(selectQuality.value);
    videoStage.focus({ preventScroll: true });
  });

  selectScale.addEventListener('change', () => {
    videoStage.classList.toggle('scale-fit', selectScale.value === 'fit');
    videoStage.classList.toggle('scale-width', selectScale.value === 'width');
    videoStage.classList.toggle('scale-fill', selectScale.value === 'fill');
    videoStage.classList.toggle('scale-actual', selectScale.value === 'actual');
    videoStage.focus({ preventScroll: true });
  });
  videoStage.classList.add('scale-fit');

  btnViewOnly.addEventListener('click', () => {
    const next = btnViewOnly.getAttribute('aria-pressed') !== 'true';
    btnViewOnly.setAttribute('aria-pressed', String(next));
    btnViewOnly.textContent = next ? 'View Only' : 'Control On';
    viewer.setViewOnly(next);
    videoStage.focus({ preventScroll: true });
  });

  let currentCursorMode = 'remote';
  btnCursorMode.addEventListener('click', () => {
    currentCursorMode = currentCursorMode === 'remote' ? 'instant' : 'remote';
    btnCursorMode.textContent = currentCursorMode === 'remote' ? 'Cursor: Remote' : 'Cursor: Instant';
    viewer.setCursorMode(currentCursorMode);
    videoStage.focus({ preventScroll: true });
  });

  btnClipboardToggle.addEventListener('click', () => {
    const next = btnClipboardToggle.getAttribute('aria-pressed') !== 'true';
    btnClipboardToggle.setAttribute('aria-pressed', String(next));
    viewer.setClipboardEnabled(next);
    videoStage.focus({ preventScroll: true });
  });

  if (window.deskflow.platform === 'win32') {
    winAdminBox.hidden = false;
    btnRelaunchAdmin.addEventListener('click', async () => {
      btnRelaunchAdmin.disabled = true;
      btnRelaunchAdmin.textContent = 'Waiting for Windows approval...';
      const result = await window.deskflow.relaunchAsAdmin();
      if (!result || result.ok !== true) {
        btnRelaunchAdmin.disabled = false;
        btnRelaunchAdmin.textContent = 'Restart as Admin';
      }
    });
  }

  btnMinimizeHost.addEventListener('click', () => {
    viewer.minimizeHost();
    videoStage.focus({ preventScroll: true });
  });

  btnReleaseKeys.addEventListener('click', () => {
    viewer.releaseKeys();
    videoStage.focus({ preventScroll: true });
  });

  btnFullscreen.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      sessionView.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
    videoStage.focus({ preventScroll: true });
  });

  // Fullscreen toolbar reveal: never steal the pointer from the remote
  // desktop unless the user deliberately rests on the visible bar.
  const sessionToolbar = sessionView.querySelector('.session-toolbar');
  const toolbarReveal = new window.DeskFlowToolbarReveal({
    onChange: (state) => {
      sessionView.classList.toggle('toolbar-peek', state === 'peek');
      sessionView.classList.toggle('toolbar-open', state === 'open');
    },
  });

  sessionView.addEventListener('pointermove', (ev) => {
    if (!document.fullscreenElement) return;
    toolbarReveal.pointerMove({
      y: ev.clientY,
      buttons: ev.buttons,
      viewportHeight: window.innerHeight,
      barTop: window.innerHeight - sessionToolbar.offsetHeight,
    });
  });

  sessionView.addEventListener('pointerdown', (ev) => {
    if (!document.fullscreenElement) return;
    toolbarReveal.pointerDown(sessionToolbar.contains(ev.target));
  });

  document.addEventListener('fullscreenchange', () => {
    btnFullscreen.textContent = document.fullscreenElement ? 'Exit Fullscreen' : 'Fullscreen';
    toolbarReveal.reset();
  });

  btnDisconnectSession.addEventListener('click', () => viewer.disconnect(true));
  btnCancelReconnect.addEventListener('click', () => viewer.disconnect(true));

  // Boot
  async function init() {
    config = await window.deskflow.getConfig();
    renderConfigUI();
    connectSignaling();
    await refreshLanAndPermissions();
    setInterval(refreshLanAndPermissions, 4000);
  }

  init();
})();
