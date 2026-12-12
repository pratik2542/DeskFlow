'use strict';

const { mapNormalizedPointToDisplay } = require('../common/protocol');
const { InputDriver } = require('./input-driver');
const { WindowsNativeClient } = require('./windows-native-client');

function attachInputPort(port, driver, getDisplays, native = null) {
  let activeDisplayId = null;
  const nativeSessions = new Set();
  let framePending = false;
  const onDesktop = (message) => {
    if (!nativeSessions.size) return;
    if (message.t === 'frame') {
      if (framePending) return;
      framePending = true;
    }
    port.postMessage(message);
  };
  if (native) native.on('desktop', onDesktop);
  port.on('message', ({ data: cmd }) => {
    if (!cmd || typeof cmd !== 'object') {
      console.error('[InputDriver] Invalid input command');
      return;
    }
    switch (cmd.t) {
      case 'native:frame-ack':
        framePending = false;
        break;
      case 'native:start':
        if (!native || typeof cmd.sessionId !== 'string' || cmd.sessionId.length > 128) {
          console.error('[InputDriver] Invalid native session start');
          return;
        }
        nativeSessions.add(cmd.sessionId);
        native.startSession(cmd.sessionId);
        port.postMessage(native.status);
        break;
      case 'native:stop':
        if (native && nativeSessions.delete(cmd.sessionId)) native.stopSession(cmd.sessionId);
        break;
      case 'move':
      case 'down':
      case 'up': {
        if (!Number.isFinite(cmd.nx) || !Number.isFinite(cmd.ny) ||
            (cmd.t !== 'move' && ![0, 1, 2].includes(cmd.btn ?? 0))) {
          console.error('[InputDriver] Invalid pointer command');
          return;
        }
        const displays = getDisplays();
        const requestedId = cmd.displayId ?? activeDisplayId;
        const display = requestedId === null
          ? displays.find((d) => d.isPrimary) || displays[0]
          : displays.find((d) => String(d.id) === String(requestedId));
        if (!display) {
          console.error(`[InputDriver] Input display unavailable: ${requestedId}`);
          return;
        }
        activeDisplayId = display.id;
        const pt = mapNormalizedPointToDisplay(cmd.nx, cmd.ny, display.bounds);
        if (cmd.t === 'move') driver.moveMouse(pt.x, pt.y);
        else driver.mouseButton(pt.x, pt.y, cmd.btn ?? 0, cmd.t === 'down');
        break;
      }
      case 'wheel':
        if (!Number.isFinite(cmd.dx) || !Number.isFinite(cmd.dy)) {
          console.error('[InputDriver] Invalid wheel command');
          return;
        }
        driver.wheel(cmd.dx, cmd.dy);
        break;
      case 'key':
        if (typeof cmd.code !== 'string' || typeof cmd.down !== 'boolean') {
          console.error('[InputDriver] Invalid key command');
          return;
        }
        driver.keyEvent({ code: cmd.code, down: cmd.down, mods: cmd.mods, key: cmd.key });
        break;
      case 'release_all':
        driver.releaseAll();
        break;
      default:
        console.error(`[InputDriver] Unknown input command: ${cmd.t}`);
    }
  });
  port.on('close', () => {
    driver.releaseAll();
    if (native) {
      native.removeListener('desktop', onDesktop);
      for (const id of nativeSessions) native.stopSession(id);
    }
  });
  port.start();
}

if (require.main === module && process.parentPort) {
  const fallback = new InputDriver();
  const native = new WindowsNativeClient();
  const driver = Object.fromEntries(
    ['moveMouse', 'mouseButton', 'wheel', 'keyEvent', 'releaseAll'].map((method) => [
      method, (...args) => {
        if (!native.dispatch(method, args)) fallback[method](...args);
      },
    ])
  );
  native.on('desktop', (message) => {
    if (message.t === 'status' && message.state === 'ready') fallback.releaseAll();
  });
  let displays = [];
  fallback.start();
  process.parentPort.on('message', ({ data, ports }) => {
    if (data.type === 'displays') {
      displays = data.displays;
    } else if (data.type === 'connect') {
      displays = data.displays;
      attachInputPort(ports[0], driver, () => displays, native);
    } else if (data.type === 'stop') {
      try {
        native.stop();
        fallback.stop();
      } finally {
        process.exit(0);
      }
    } else {
      console.error(`[InputDriver] Unknown helper message: ${data.type}`);
    }
  });
}

module.exports = { attachInputPort };
