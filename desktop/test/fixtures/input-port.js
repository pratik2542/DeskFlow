'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter, once } = require('node:events');
const { attachInputPort } = require('../../src/main/windows-input-process');

if (process.type === 'browser') {
  const { app, utilityProcess, MessageChannelMain } = require('electron');
  const resultPath = process.argv[2];
  app.setPath('userData', path.dirname(resultPath));
  app.whenReady().then(async () => {
    const host = utilityProcess.fork(__filename, ['host']);
    const sender = utilityProcess.fork(__filename, ['sender', resultPath]);
    try {
      const ready = Promise.all([once(host, 'message'), once(sender, 'message')]);
      const { port1, port2 } = new MessageChannelMain();
      host.postMessage({}, [port1]);
      sender.postMessage({}, [port2]);
      await ready;
      const blockedAt = Date.now();
      sender.postMessage({ type: 'go' });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
      const unblockedAt = Date.now();
      const events = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      assert.deepEqual(events.map((e) => e.args), [
        [-1200, 0, 0, true], [-1, 1919], [-1, 1919, 0, false], [],
      ]);
      assert.ok(events.every((e) => e.at >= blockedAt && e.at < unblockedAt),
        'all input, including mouse-up, must arrive while the main thread is blocked');
      const exits = Promise.all([once(host, 'exit'), once(sender, 'exit')]);
      host.kill();
      sender.kill();
      await exits;
      app.exit(0);
    } catch (error) {
      console.error(error);
      host.kill();
      sender.kill();
      app.exit(1);
    }
  });
} else if (process.argv[2] === 'host') {
  process.parentPort.once('message', ({ ports: [port] }) => {
    const record = (...args) => port.postMessage({ args, at: Date.now() });
    attachInputPort(port, {
      moveMouse: record, mouseButton: record, releaseAll: record,
    }, () => [{ id: 'portrait', isPrimary: true, bounds: { x: -1200, y: 0, width: 1200, height: 1920 } }]);
    process.parentPort.postMessage('ready');
  });
} else {
  let bridge;
  const ipcRenderer = new EventEmitter();
  ipcRenderer.send = (channel) => assert.equal(channel, 'input:connect', 'input must not use main-thread IPC');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../src/main/preload.js'), 'utf8'), {
    process: { platform: 'win32' },
    console,
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer,
    }),
  });
  process.parentPort.once('message', (event) => {
    const events = [];
    event.ports[0].on('message', ({ data }) => {
      events.push(data);
      if (events.length === 4) fs.writeFileSync(process.argv[3], JSON.stringify(events));
    });
    ipcRenderer.emit('input:port', event);
    process.parentPort.once('message', () => {
      bridge.dispatchInput({ t: 'down', nx: 0, ny: 0, btn: 0, displayId: 'portrait' });
      bridge.dispatchInput({ t: 'move', nx: 1, ny: 1, displayId: 'portrait' });
      bridge.dispatchInput({ t: 'up', nx: 1, ny: 1, btn: 0, displayId: 'portrait' });
      bridge.releaseAllInputs();
    });
    process.parentPort.postMessage('ready');
  });
}
