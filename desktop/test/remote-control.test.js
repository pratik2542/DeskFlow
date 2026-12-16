'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { InputDriver } = require('../src/main/input-driver');

test('Windows direct input delivers portrait clicks and releases while Electron main is blocked', {
  skip: process.platform === 'linux' && !process.env.DISPLAY,
  timeout: 20000,
}, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deskflow-input-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  await promisify(execFile)(require('electron'), [
    path.join(__dirname, 'fixtures/input-port.js'), path.join(directory, 'result.json'),
  ], { env, timeout: 15000 });
});

test('Windows preload preserves click boundaries while waiting for its port and reports helper failure', () => {
  const ipcRenderer = new EventEmitter();
  const ipcMessages = [];
  const delivered = [];
  let bridge;
  ipcRenderer.send = (...args) => ipcMessages.push(args);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/preload.js'), 'utf8'), {
    process: { platform: 'win32' },
    console: { error() {} },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer,
    }),
  });
  bridge.dispatchInput({ t: 'move', nx: 0.1, ny: 0.1 });
  bridge.dispatchInput({ t: 'move', nx: 0.2, ny: 0.2 });
  bridge.dispatchInput({ t: 'down', nx: 0.2, ny: 0.2, btn: 0 });
  bridge.dispatchInput({ t: 'move', nx: 0.3, ny: 0.3 });
  bridge.releaseAllInputs();
  ipcRenderer.emit('input:port', { ports: [{ start() {}, postMessage: (cmd) => delivered.push(cmd) }] });
  assert.deepEqual(delivered.map((cmd) => cmd.t), ['move', 'down', 'move', 'release_all']);
  assert.equal(delivered[0].nx, 0.2);
  assert.deepEqual(ipcMessages, [['input:connect']], 'main IPC is only used to establish the port');
  ipcRenderer.emit('input:error', {}, 'Input process stopped');
  assert.throws(() => bridge.dispatchInput({ t: 'move', nx: 0, ny: 0 }), /Input process stopped/);
});

test('Windows SendInput uses an aligned native INPUT layout and atomic physical coordinates', () => {
  const koffi = require('../node_modules/koffi');
  const calls = [];
  const moduleObject = { exports: {} };
  const nativeKoffi = {
    ...koffi,
    load: () => ({
      func(signature) {
        if (signature.includes('SendInput(')) {
          return (count, inputs, size) => {
            const buffer = Buffer.alloc(size);
            koffi.encode(buffer, 'DeskFlowInput', inputs[0]);
            assert.equal(buffer.readUInt32LE(0), inputs[0].type);
            calls.push({ count, inputs, size });
            return count;
          };
        }
        if (signature.includes('GetSystemMetrics(')) {
          return (index) => ({ 76: -1920, 77: -1080, 78: 3840, 79: 2160 })[index];
        }
        if (signature.includes('MapVirtualKeyA(')) return () => 0x1e;
        return () => 1;
      },
    }),
  };
  const context = vm.createContext({
    require: (name) => {
      if (name === 'koffi') return nativeKoffi;
      if (name === '../common/keymap') return require('../src/common/keymap');
      return require(name);
    },
    module: moduleObject,
    process,
    console: { log() {}, warn() {} },
    __dirname: path.join(__dirname, '../src/main'),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/main/input-driver.js'), 'utf8'), context);
  const driver = new moduleObject.exports.InputDriver();
  driver.platform = 'win32';
  assert.equal(driver.initWindowsKoffi(), true);
  driver.mouseButton(-1920, -1080, 0, true);
  const first = calls[0];
  assert.equal(first.size, process.arch === 'ia32' ? 28 : 40);
  assert.equal(first.count, 1, 'position and button must be injected atomically');
  const mouse = first.inputs[0].data.mouse;
  assert.equal(mouse.dwFlags, 0x0001 | 0x0002 | 0x8000 | 0x4000);
  assert.ok(mouse.dx >= 0 && mouse.dx < 32);
  assert.ok(mouse.dy >= 0 && mouse.dy < 32);
  driver.moveMouse(1919, 1079);
  const last = calls[1].inputs[0].data.mouse;
  assert.ok(last.dx > 65500 && last.dx <= 65535);
  assert.ok(last.dy > 65500 && last.dy <= 65535);
  driver.wheel(0, 120);
  assert.equal(calls[2].inputs[0].data.mouse.dwFlags, 0x0800, 'scroll must not reposition the cursor');
  driver.keyEvent({ code: 'ArrowLeft', down: false });
  assert.equal(calls[3].inputs[0].data.keyboard.dwFlags, 3);
});

test('Windows rejects invalid virtual desktop dimensions without injecting at a wrong position', () => {
  const driver = new InputDriver();
  let injected = false;
  driver.winApi = {
    GetSystemMetrics: () => 0,
    SendInput: () => { injected = true; },
  };
  const original = console.error;
  const errors = [];
  console.error = (message) => errors.push(message);
  try {
    driver.sendWindowsMouse(0, 50, 50);
  } finally {
    console.error = original;
  }
  assert.equal(injected, false);
  assert.equal(errors.length, 1);
});

function loadRenderer(name, extra = {}) {
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    window: {
      addEventListener() {},
      deskflow: { stopClipboardSync() {} },
    },
    console,
    performance: { now: () => 1 },
    setTimeout(callback) {
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout(id) { timers.delete(id); },
    clearInterval() {},
    ...extra,
  });
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer', name), 'utf8');
  vm.runInContext(source, context);
  return { context, timers };
}

function makeViewer(extra) {
  const loaded = loadRenderer('webrtc-viewer.js', extra);
  const events = {};
  const stage = {
    addEventListener(name, callback) { events[name] = callback; },
    classList: { remove() {}, toggle() {} },
  };
  const viewer = new loaded.context.window.DeskFlowViewer({
    videoEl: {},
    canvasEl: {},
    stageEl: stage,
    getConfig: () => ({ iceServers: [] }),
    sendSignal() {},
    onStatusUpdate() {},
  });
  viewer.session = {
    targetSpec: { mode: 'signaling', deviceId: '123456789' },
    sessionId: 'test',
  };
  return { ...loaded, viewer, events };
}

test('viewer drops congested pointer traffic, but still sends reliable button events', () => {
  const { viewer } = makeViewer();
  const moves = [];
  const controls = [];
  viewer.pointerChannel = {
    readyState: 'open',
    bufferedAmount: 1025,
    send: (msg) => moves.push(JSON.parse(msg)),
  };
  viewer.controlChannel = {
    readyState: 'open',
    send: (msg) => controls.push(JSON.parse(msg)),
  };
  viewer.sendPointerMove(0.1, 0.2);
  viewer.sendControl({ t: 'down', nx: 0.3, ny: 0.4, btn: 0 });
  assert.equal(moves.length, 0);
  assert.equal(controls.length, 1);
  viewer.pointerChannel.bufferedAmount = 0;
  viewer.sendPointerMove(0.5, 0.6);
  assert.deepEqual(moves, [{ t: 'move', nx: 0.5, ny: 0.6, seq: 3 }]);

  viewer.pointerChannel.readyState = 'closed';
  viewer.sendPointerMove(0.7, 0.8);
  assert.deepEqual(controls[1], { t: 'move', nx: 0.7, ny: 0.8, seq: 4 });
});

test('drag moves share the reliable button channel and stale pointer packets cannot undo a click', async () => {
  const { viewer } = makeViewer();
  const controls = [];
  viewer.controlChannel = {
    readyState: 'open', bufferedAmount: 0,
    send: (msg) => controls.push(JSON.parse(msg)),
  };
  viewer.pointerChannel = { readyState: 'open', send() { assert.fail('drag used unordered channel'); } };
  viewer.pointerButtons.add(0);
  viewer.sendControl({ t: 'down', nx: 0.1, ny: 0.2, btn: 0 });
  viewer.sendPointerMove(0.3, 0.4);
  viewer.sendControl({ t: 'up', nx: 0.3, ny: 0.4, btn: 0 });
  assert.deepEqual(controls.map((msg) => msg.t), ['down', 'move', 'up']);
  const { context } = loadRenderer('webrtc-host.js');
  const injected = [];
  context.window.deskflow = { dispatchInput: (msg) => injected.push(msg) };
  const host = new context.window.DeskFlowHost({});
  const session = { allowInput: true, activeDisplayId: 'primary' };
  for (const msg of controls) await host.handleControlMessage(session, msg);
  await host.handleControlMessage(session, { t: 'move', nx: 0, ny: 0, seq: 1 });
  assert.equal(injected.length, 3);
  await host.handleControlMessage(session, { t: 'move', nx: 0.8, ny: 0.9 });
  assert.equal(injected.length, 4, 'legacy and mobile viewers remain supported');
});

test('viewer cleanup cancels a throttled move before another session starts', () => {
  const { viewer, events, timers } = makeViewer();
  viewer.getNormalizedCoords = () => ({ nx: 0.5, ny: 0.5 });
  events.pointermove({ clientX: 10, clientY: 10 });
  assert.equal(timers.size, 1);
  assert.ok(viewer.pendingMove);
  viewer.cleanupConnection();
  assert.equal(timers.size, 0);
  assert.equal(viewer.pendingMove, null);
});

test('viewer maps the top and bottom of letterboxed and scrolled video to the correct pixels', () => {
  const { viewer } = makeViewer({ getComputedStyle: () => ({ objectFit: 'contain' }) });
  viewer.videoEl = {
    videoWidth: 1200,
    videoHeight: 1920,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 1000, height: 800 }),
  };
  const top = viewer.getNormalizedCoords(350, 50);
  assert.equal(top.nx, 0);
  assert.equal(top.ny, 0);
  const bottom = viewer.getNormalizedCoords(850, 850);
  assert.equal(bottom.nx, 1);
  assert.equal(bottom.ny, 1);
  viewer.videoEl.getBoundingClientRect = () => ({ left: -100, top: -300, width: 1200, height: 1920 });
  const scrolled = viewer.getNormalizedCoords(500, 660);
  assert.equal(scrolled.nx, 0.5);
  assert.equal(scrolled.ny, 0.5);
});

test('portrait True Color canvas maps fullscreen and letterboxed clicks independently of hidden video', () => {
  const { viewer } = makeViewer({ getComputedStyle: () => ({ objectFit: 'contain' }) });
  viewer.webCodecsActive = true;
  viewer.videoEl = { getBoundingClientRect() { assert.fail('hidden video must not be used'); } };
  viewer.canvasEl = {
    width: 1200, height: 1920,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1200, height: 1920 }),
  };
  assert.equal(viewer.getNormalizedCoords(600, 0).ny, 0);
  assert.equal(viewer.getNormalizedCoords(1200, 1920).ny, 1);
  viewer.canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 645, height: 1920 });
  assert.equal(viewer.getNormalizedCoords(322.5, 444).ny, 0);
  assert.equal(viewer.getNormalizedCoords(322.5, 1476).ny, 1);
});

test('protected desktop temporarily uses the WebRTC video surface and preserves the selected True Color mode', () => {
  const { viewer } = makeViewer({ VideoDecoder: class {} });
  viewer.setQuality('rgb444');
  assert.equal(viewer.webCodecsActive, true);
  viewer.handleIncomingControl({ t: 'native-desktop', active: true });
  assert.equal(viewer.nativeDesktopActive, true);
  assert.equal(viewer.webCodecsActive, false);
  assert.equal(viewer.videoEl.hidden, false);
  assert.equal(viewer.canvasEl.hidden, true);
  viewer.setQuality('rgb444');
  assert.equal(viewer.webCodecsActive, false, 'quality changes must not hide a protected UAC prompt');
  viewer.handleIncomingControl({ t: 'native-desktop', active: false });
  assert.equal(viewer.webCodecsActive, true);
  assert.equal(viewer.videoEl.hidden, true);
  assert.equal(viewer.canvasEl.hidden, false);
});

test('native protected capture crops physical portrait bounds, replaces/restores video, and blocks blind input on failure', async () => {
  const replaced = [];
  const drawn = [];
  const messages = [];
  let closedImages = 0;
  const normalTrack = { kind: 'normal' };
  const nativeTrack = { kind: 'native' };
  const canvas = {
    width: 0, height: 0,
    captureStream: () => ({ getVideoTracks: () => [nativeTrack] }),
    getContext: () => ({ drawImage: (...args) => drawn.push(args), clearRect() {} }),
  };
  const { context } = loadRenderer('webrtc-host.js', {
    Blob,
    document: { createElement: () => canvas },
    createImageBitmap: async () => ({ width: 2400, height: 1920, close() { closedImages++; } }),
  });
  context.window.deskflow.dispatchInput = () => assert.fail('must not inject into an unseen failed desktop');
  const host = new context.window.DeskFlowHost({});
  context.window.deskflow.releaseAllInputs = () => {};
  host.sendControlToViewer = (_session, message) => messages.push(message);
  const session = {
    activeDisplayId: 'portrait',
    displays: [{
      id: 'portrait',
      bounds: { x: -800, y: 0, width: 800, height: 1280 },
      inputBounds: { x: -1200, y: 0, width: 1200, height: 1920 },
    }],
    quality: 'auto', allowInput: true,
    stream: { getVideoTracks: () => [normalTrack] },
    videoSender: { replaceTrack: async (track) => replaced.push(track) },
  };
  host.sessions.set('approved', session);
  await host.handleNativeDesktop({ t: 'desktop', secure: true });
  await host.handleNativeDesktop({
    t: 'frame', jpeg: new Uint8Array([1]),
    bounds: { x: -1200, y: 0, width: 2400, height: 1920 },
  });
  assert.equal(canvas.width, 1200, 'use physical, not DIP, dimensions');
  assert.equal(canvas.height, 1920);
  assert.deepEqual(drawn[0].slice(1), [0, 0, 1200, 1920, 0, 0, 1200, 1920]);
  assert.deepEqual(replaced, [nativeTrack]);
  assert.equal(messages.at(-1).active, true);
  assert.equal(closedImages, 1);
  await host.handleNativeDesktop({ t: 'desktop', secure: false });
  assert.deepEqual(replaced, [nativeTrack, normalTrack]);
  assert.equal(messages.at(-1).active, false);
  await host.handleNativeDesktop({ t: 'desktop', secure: true });
  await host.handleNativeDesktop({ t: 'status', state: 'failed', message: 'Agent stopped' });
  assert.equal(session.nativeFailed, true, 'block input even if failure happened before the first secure frame');
  await host.handleControlMessage(session, { t: 'down', nx: 0.5, ny: 0.5, btn: 0 });
  session.nativeActive = true;
  const firstPingMessage = messages.length;
  await host.handleControlMessage(session, { t: 'ping', ts: 1 });
  assert.equal(messages.slice(firstPingMessage).some((msg) => msg.t === 'native-desktop'), false,
    'a heartbeat must not replace the error with a successful protected-desktop notice');
});

test('late native frames are discarded when Windows returns to its normal desktop during decode', async () => {
  let completeDecode;
  let closed = false;
  const { context } = loadRenderer('webrtc-host.js', {
    Blob,
    createImageBitmap: () => new Promise((resolve) => { completeDecode = resolve; }),
    document: { createElement() { assert.fail('must not present a stale secure frame'); } },
  });
  const host = new context.window.DeskFlowHost({});
  context.window.deskflow.releaseAllInputs = () => {};
  host.sessions.set('approved', {});
  await host.handleNativeDesktop({ t: 'desktop', secure: true });
  const pending = host.handleNativeDesktop({ t: 'frame', jpeg: new Uint8Array([1]) });
  await host.handleNativeDesktop({ t: 'desktop', secure: false });
  completeDecode({ close() { closed = true; } });
  await pending;
  assert.equal(closed, true);
  assert.equal(host.processingNativeFrame, false);
});

test('True Color bounds latency without ever dropping recovery keyframes', async () => {
  let read;
  let encoder;
  const encoded = [];
  const sent = [];
  const configured = [];
  class Encoder {
    static async isConfigSupported() { return { supported: true }; }
    constructor(callbacks) { encoder = this; this.callbacks = callbacks; this.encodeQueueSize = 0; }
    configure(config) { this.state = 'configured'; configured.push(config); }
    encode(_frame, options) { encoded.push(options); }
    close() { this.state = 'closed'; }
    output(type) {
      this.callbacks.output({ type, timestamp: 1, byteLength: 1, copyTo: (bytes) => bytes.fill(1) });
    }
  }
  const reader = {
    read: () => new Promise((resolve) => { read = resolve; }),
    cancel() { read({ done: true }); return Promise.resolve(); },
  };
  const { context } = loadRenderer('webrtc-host.js', {
    AbortController, VideoEncoder: Encoder,
    MediaStreamTrackProcessor: class {
      constructor(options) {
        assert.equal(options.maxBufferSize, 1, 'capture must retain only the latest pending frame');
        this.readable = { getReader: () => reader };
      }
    },
  });
  const host = new context.window.DeskFlowHost({});
  const session = {
    quality: 'rgb444',
    stream: { getVideoTracks: () => [{ getSettings: () => ({ width: 1200, height: 1920 }) }] },
    video444Channel: { readyState: 'open', bufferedAmount: 256 * 1024 + 1, send: (data) => sent.push(data) },
  };
  await host.startWebCodecs444(session);
  const frame = () => new Promise((resolve) => {
    read({ value: { codedWidth: 1200, codedHeight: 1920, close: resolve } });
  });
  await frame();
  assert.equal(encoded.length, 0, 'do not encode into a network backlog');
  session.video444Channel.bufferedAmount = 256 * 1024;
  await frame();
  assert.equal(encoded[0].keyFrame, true);
  assert.ok(configured[0].bitrate <= 20_000_000, 'software VP9 bitrate must stay realtime-encodable');

  // A keyframe is the recovery mechanism: it must be sent even when the
  // channel is briefly over budget, otherwise the stream freezes forever.
  session.video444Channel.bufferedAmount = 2_000_000;
  encoder.output('key');
  assert.equal(sent.length, 1, 'never drop a keyframe');
  encoder.output('delta');
  session.video444Channel.bufferedAmount = 0;
  encoder.output('delta');
  assert.equal(sent.length, 1, 'dependent deltas must not be sent after an encoded delta is dropped');
  await frame();
  assert.equal(encoded[1].keyFrame, true, 'request a keyframe immediately, not after 120 frames');
  encoder.output('key');
  encoder.output('delta');
  assert.equal(sent.length, 3);
  encoder.encodeQueueSize = 2;
  await frame();
  assert.equal(encoded.length, 2, 'do not accumulate pending encode work');
  await host.handleControlMessage(session, { t: 'video-keyframe' });
  encoder.encodeQueueSize = 0;
  await frame();
  assert.equal(encoded[2].keyFrame, true);
  host.stopWebCodecs444(session);
});

test('fullscreen toolbar never captures the pointer while the user works the remote taskbar', () => {
  const { context, timers } = loadRenderer('fullscreen-toolbar.js');
  const states = [];
  const reveal = new context.window.DeskFlowToolbarReveal({ onChange: (state) => states.push(state) });
  const fireTimers = () => {
    for (const [id, callback] of Array.from(timers)) {
      timers.delete(id);
      callback();
    }
  };
  const move = (y, buttons = 0) => reveal.pointerMove({ y, buttons, viewportHeight: 1920, barTop: 1820 });

  // Hovering a taskbar icon (above the edge strip) never reveals anything.
  move(1900);
  assert.equal(timers.size, 0);
  // Clicking or dragging at the very edge never reveals anything either.
  move(1918, 1);
  assert.equal(timers.size, 0);

  // Resting idle on the extreme edge only PEEKS the bar — it stays
  // click-through, and staying on the edge never arms it.
  move(1918);
  fireTimers();
  assert.deepEqual(states, ['peek']);
  move(1918);
  assert.equal(timers.size, 0, 'resting on the edge must never arm the toolbar');

  // Deliberately resting on the visible bar body makes it interactive.
  move(1850);
  fireTimers();
  assert.deepEqual(states, ['peek', 'open']);

  // Moving back above the bar hides it again.
  move(1500);
  assert.deepEqual(states, ['peek', 'open', 'hidden']);

  // A remote click cancels a pending peek so drags are never interrupted.
  move(1918);
  assert.equal(timers.size, 1);
  reveal.pointerDown(false);
  assert.equal(timers.size, 0);
  assert.equal(reveal.state, 'hidden');

  // Passing through the bar area quickly on the way to a taskbar icon
  // never opens it: the arm timer is cancelled when the pointer presses.
  move(1918);
  fireTimers();
  move(1850);
  move(1850, 1);
  fireTimers();
  assert.equal(reveal.state, 'peek', 'a click on the bar body while peeked must not open it');
  reveal.reset();
  assert.equal(reveal.state, 'hidden');
});

test('True Color decoder discards backlog and resumes only at a fresh keyframe', () => {
  const decoders = [];
  const decoded = [];
  class Decoder {
    constructor() { decoders.push(this); this.decodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    decode(chunk) { decoded.push(chunk); }
    close() { this.state = 'closed'; }
  }
  const { viewer } = makeViewer({
    VideoDecoder: Decoder,
    EncodedVideoChunk: class { constructor(options) { Object.assign(this, options); } },
  });
  const controls = [];
  viewer.sendControl = (msg) => controls.push(msg);
  const packet = (key) => {
    const data = new ArrayBuffer(18);
    const view = new DataView(data);
    view.setUint8(0, key ? 3 : 2);
    view.setUint32(1, 1200, true);
    view.setUint32(5, 1920, true);
    return data;
  };
  viewer.handleWebCodecsChunk(packet(true));
  decoders[0].decodeQueueSize = 3;
  viewer.handleWebCodecsChunk(packet(false));
  assert.equal(decoders[0].state, 'closed', 'cancel queued stale frames');
  assert.equal(controls[0].t, 'video-keyframe');
  viewer.handleWebCodecsChunk(packet(false));
  assert.equal(decoded.length, 1, 'wait for a decodable frame');
  viewer.handleWebCodecsChunk(packet(true));
  assert.equal(decoders.length, 2);
  assert.equal(decoded.length, 2);
  assert.equal(decoded[1].type, 'key');
});

test('WebRTC negotiation prefers low-latency codecs without imposing a bitrate floor', async () => {
  let negotiatedCodecs;
  let offer;
  const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=fmtp:96 profile-id=0\r\n';
  class Peer {
    addTransceiver() {
      return { setCodecPreferences: (codecs) => { negotiatedCodecs = codecs; } };
    }
    createDataChannel() { return {}; }
    async createOffer() { return { type: 'offer', sdp }; }
    async setLocalDescription(description) { this.localDescription = description; }
  }
  const codecs = [
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=2' },
    { mimeType: 'video/AV1' },
    { mimeType: 'video/VP8' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
  ];
  const { viewer } = makeViewer({
    RTCPeerConnection: Peer,
    RTCRtpReceiver: { getCapabilities: () => ({ codecs }) },
  });
  viewer.sendSessionSignal = (message) => { offer = message; };
  await viewer.startWebRTC();
  assert.deepEqual(Array.from(negotiatedCodecs, (c) => c.mimeType),
    ['video/H264', 'video/VP8', 'video/VP9', 'video/AV1']);
  assert.equal(offer.sdp.sdp, sdp);
});

test('capture and sender use the selected FPS for every quality profile', async () => {
  const captures = [];
  const parameters = [];
  const { context } = loadRenderer('webrtc-host.js', {
    navigator: { mediaDevices: {
      async getUserMedia(constraints) { captures.push(constraints); return {}; },
    } },
  });
  const host = new context.window.DeskFlowHost({});
  const session = { videoSender: {
    getParameters: () => ({ encodings: [{}] }),
    async setParameters(value) { parameters.push(value); },
  } };
  for (const [quality, fps] of [
    ['auto', 60], ['ultra', 60], ['max120', 120], ['rgb444', 30], ['balanced', 30], ['low', 15],
  ]) {
    await host.captureDisplayStream('portrait', quality);
    await host.applyBitrate(session, quality);
    assert.equal(captures.at(-1).video.mandatory.maxFrameRate, fps, quality);
    assert.equal(parameters.at(-1).encodings[0].maxFramerate, fps, quality);
  }
});

test('capture fallback preserves the requested FPS when size constraints are rejected', async () => {
  const requests = [];
  const warnings = [];
  const { context } = loadRenderer('webrtc-host.js', {
    console: { warn: (...args) => warnings.push(args) },
    navigator: { mediaDevices: {
      async getUserMedia(constraints) {
        requests.push(constraints);
        if (requests.length === 1) throw new Error('Unsupported capture dimensions');
        return {};
      },
    } },
  });
  const host = new context.window.DeskFlowHost({});
  await host.captureDisplayStream('portrait', 'low');
  assert.equal(requests[1].video.mandatory.maxFrameRate, 15);
  assert.equal(requests[1].video.mandatory.chromeMediaSourceId, 'portrait');
  assert.equal(requests[1].video.mandatory.maxWidth, undefined);
  assert.equal(warnings.length, 1);
});

test('late quality captures cannot replace the selected stream or restart an obsolete encoder', async () => {
  const { context } = loadRenderer('webrtc-host.js');
  const host = new context.window.DeskFlowHost({});
  const pending = [];
  const stopped = [];
  const encoders = [];
  host.captureDisplayStream = () => new Promise(resolve => pending.push(resolve));
  host.startWebCodecs444 = async session => encoders.push(session.stream);
  const stream = name => {
    const track = { stop() { stopped.push(name); } };
    return { getVideoTracks: () => [track], getTracks: () => [track] };
  };
  const original = stream('original');
  const obsolete = stream('obsolete');
  const latest = stream('latest');
  const session = { stream: original };
  const first = host.updateCapture(session, { id: 'one', sourceId: 'one' }, 'rgb444');
  const second = host.updateCapture(session, { id: 'two', sourceId: 'two' }, 'balanced');
  pending[1](latest);
  await second;
  pending[0](obsolete);
  await first;
  assert.equal(session.stream, latest);
  assert.equal(session.activeDisplayId, 'two');
  assert.deepEqual(stopped, ['original', 'obsolete']);
  assert.deepEqual(encoders, []);
  const closing = host.updateCapture(session, { id: 'one', sourceId: 'one' }, 'rgb444');
  session.closed = true;
  pending[2](stream('closed'));
  await closing;
  assert.equal(session.stream, latest);
  assert.equal(stopped.at(-1), 'closed');
});

test('a newly opened control channel reapplies selected quality and restores its presentation', async () => {
  const channels = new Map();
  class Peer {
    addTransceiver() { return {}; }
    createDataChannel(name) {
      const channel = {};
      channels.set(name, channel);
      return channel;
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(description) { this.localDescription = description; }
  }
  const { viewer } = makeViewer({ RTCPeerConnection: Peer, RTCRtpReceiver: {} });
  const sent = [];
  viewer.selectedQuality = 'rgb444';
  viewer.sendControl = message => sent.push({ ...message });
  viewer.startHeartbeatAndClipboard = () => {};
  let presentations = 0;
  viewer.updateVideoPresentation = () => { presentations++; };
  await viewer.startWebRTC();
  channels.get('control').onopen();
  assert.deepEqual(sent, [{ t: 'set-quality', quality: 'rgb444' }]);
  assert.equal(presentations, 1);
});

test('Auto video adapts resolution under load while explicit sharp modes preserve it', async () => {
  const { context } = loadRenderer('webrtc-host.js');
  const host = new context.window.DeskFlowHost({});
  let applied;
  const session = {
    videoSender: {
      getParameters: () => ({ encodings: [{}] }),
      async setParameters(params) { applied = params; },
    },
  };
  await host.applyBitrate(session, 'auto');
  assert.equal(applied.degradationPreference, 'maintain-framerate');
  assert.equal(applied.encodings[0].maxFramerate, 60);
  assert.ok(applied.encodings[0].maxBitrate <= 12_000_000);
  await host.applyBitrate(session, 'ultra');
  assert.equal(applied.degradationPreference, 'maintain-resolution');
  assert.ok(applied.encodings[0].maxBitrate > 12_000_000);
});

test('host negotiates the sender before applying bitrate and never changes the encoding count', async () => {
  const { context } = loadRenderer('webrtc-host.js', {
    RTCSessionDescription: class { constructor(description) { Object.assign(this, description); } },
  });
  let negotiated = false;
  const applied = [];
  const reads = [];
  const sender = {
    async replaceTrack() {},
    getParameters() {
      reads.push(negotiated);
      return { encodings: negotiated ? [{}] : [] };
    },
    async setParameters(params) {
      assert.ok(negotiated, 'encoding count is not writable before negotiation');
      assert.equal(params.encodings.length, 1);
      applied.push(params);
    },
  };
  const host = new context.window.DeskFlowHost({ getConfig: () => ({}), sendSignal() {} });
  const session = {
    quality: 'auto',
    pendingIceCandidates: [],
    stream: { getVideoTracks: () => [{}] },
    pc: {
      async setRemoteDescription() {},
      getTransceivers: () => [{ receiver: { track: { kind: 'video' } }, sender }],
      async createAnswer() { return { type: 'answer', sdp: 'v=0' }; },
      async setLocalDescription(answer) { this.localDescription = answer; negotiated = true; },
    },
  };
  await host.handleOffer(session, { type: 'offer', sdp: 'v=0' });
  assert.deepEqual(reads, [true], 'do not start a parameter transaction before SDP negotiation');
  assert.equal(applied.length, 1);
});

test('quality updates serialize sender parameter transactions and defer unnegotiated encodings', async () => {
  const warnings = [];
  const { context } = loadRenderer('webrtc-host.js', { console: { warn: (...args) => warnings.push(args) } });
  const host = new context.window.DeskFlowHost({});
  let negotiated = false;
  let inFlight = false;
  const applied = [];
  const session = {
    videoSender: {
      getParameters() {
        assert.equal(inFlight, false, 'do not read a new transaction during an outstanding update');
        return { encodings: negotiated ? [{}] : [] };
      },
      async setParameters(params) {
        inFlight = true;
        await new Promise(setImmediate);
        applied.push(params);
        inFlight = false;
      },
    },
  };
  await host.applyBitrate(session, 'auto');
  assert.equal(applied.length, 0);
  assert.equal(warnings.length, 1, 'deferral must be explicit');
  negotiated = true;
  await Promise.all([host.applyBitrate(session, 'auto'), host.applyBitrate(session, 'ultra')]);
  assert.equal(applied.length, 2);
  assert.ok(applied[0].encodings[0].maxBitrate < applied[1].encodings[0].maxBitrate);
});
