'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let inputPort = null;
let inputError = null;
const pendingInputs = [];
const nativeDesktopHandlers = new Set();
let nativeDesktopStatus = null;
if (process.platform === 'win32') {
  ipcRenderer.on('input:port', (event) => {
    if (inputPort) inputPort.close();
    inputPort = event.ports[0];
    inputError = null;
    inputPort.onmessage = ({ data }) => {
      if (data.t === 'status') nativeDesktopStatus = data;
      try {
        for (const handler of nativeDesktopHandlers) handler(data);
      } finally {
        if (data.t === 'frame') inputPort.postMessage({ t: 'native:frame-ack' });
      }
    };
    inputPort.onmessageerror = () => {
      inputError = 'Windows input port failed. Restart DeskFlow.';
      console.error('[InputDriver]', inputError);
    };
    inputPort.start();
    for (const cmd of pendingInputs.splice(0)) inputPort.postMessage(cmd);
  });
  ipcRenderer.on('input:error', (_event, message) => {
    inputError = message;
    pendingInputs.length = 0;
    console.error('[InputDriver]', message);
  });
  ipcRenderer.send('input:connect');
}

function dispatchInput(cmd) {
  if (process.platform !== 'win32') {
    ipcRenderer.send('input:dispatch', cmd);
  } else if (inputError) {
    throw new Error(inputError);
  } else if (inputPort) {
    inputPort.postMessage(cmd);
  } else {
    const last = pendingInputs[pendingInputs.length - 1];
    if (cmd.t === 'move' && last?.t === 'move' && last.displayId === cmd.displayId) {
      pendingInputs[pendingInputs.length - 1] = cmd;
    } else {
      pendingInputs.push(cmd);
    }
  }
}

contextBridge.exposeInMainWorld('deskflow', {
  platform: process.platform,

  // Config & Saved Desks
  getConfig: () => ipcRenderer.invoke('config:get'),
  updateConfig: (patch) => ipcRenderer.invoke('config:update', patch),
  setUnattendedPassword: (password) => ipcRenderer.invoke('config:set-password', password),
  saveDesk: (entry) => ipcRenderer.invoke('config:save-desk', entry),
  removeDesk: (target) => ipcRenderer.invoke('config:remove-desk', target),
  getDeskPassword: (target) => ipcRenderer.invoke('config:get-desk-password', target),

  // Auth helpers executed safely in main process (has access to password hash & crypto)
  createAuthChallenge: () => ipcRenderer.invoke('auth:create-challenge'),
  verifyAuthResponse: (nonce, signature) => ipcRenderer.invoke('auth:verify-response', { nonce, signature }),
  signAuthChallenge: (nonce, salt, password, alg) =>
    ipcRenderer.invoke('auth:sign-challenge', { nonce, salt, password, alg }),

  // System, displays, permissions, LAN
  getPermissions: () => ipcRenderer.invoke('system:get-permissions'),
  requestPermissions: (kind) => ipcRenderer.invoke('system:request-permissions', kind),
  getDisplays: () => ipcRenderer.invoke('system:get-displays'),
  prepareCapture: (sourceId) => ipcRenderer.invoke('system:prepare-capture', sourceId),
  getLanState: () => ipcRenderer.invoke('system:get-lan-state'),
  setSessionPowerLock: (active) => ipcRenderer.invoke('power:set-active-session', active),

  // Input injection (Host side)
  dispatchInput,
  startNativeDesktop: (sessionId) => dispatchInput({ t: 'native:start', sessionId }),
  stopNativeDesktop: (sessionId) => dispatchInput({ t: 'native:stop', sessionId }),
  onNativeDesktop: (handler) => {
    nativeDesktopHandlers.add(handler);
    if (nativeDesktopStatus) handler(nativeDesktopStatus);
    return () => nativeDesktopHandlers.delete(handler);
  },
  releaseAllInputs: () => process.platform === 'win32'
    ? dispatchInput({ t: 'release_all' })
    : ipcRenderer.send('input:release-all'),

  // Clipboard sync
  startClipboardSync: () => ipcRenderer.invoke('clipboard:start'),
  stopClipboardSync: () => ipcRenderer.invoke('clipboard:stop'),
  writeClipboard: (text) => ipcRenderer.send('clipboard:write', text),
  onClipboardChange: (cb) => {
    const handler = (_ev, text) => cb(text);
    ipcRenderer.on('clipboard:changed', handler);
    return () => ipcRenderer.removeListener('clipboard:changed', handler);
  },

  // LAN direct signaling bridge (ensure plain JSON objects so Electron IPC structured clone never fails on RTCSessionDescription/RTCIceCandidate)
  sendLanReply: (clientId, payload) =>
    ipcRenderer.send('lan:reply', { clientId, payload: JSON.parse(JSON.stringify(payload)) }),
  onLanMessage: (cb) => {
    const handler = (_ev, msg) => cb(msg);
    ipcRenderer.on('lan:message', handler);
    return () => ipcRenderer.removeListener('lan:message', handler);
  },

  // Window notification / bring to front or minimize
  focusWindow: () => ipcRenderer.send('window:focus'),
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  relaunchAsAdmin: () => ipcRenderer.invoke('system:relaunch-admin'),
  copyText: (text) => ipcRenderer.send('clipboard:write', text),
});
