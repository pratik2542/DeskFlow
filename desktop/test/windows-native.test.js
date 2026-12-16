'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHmac } = require('node:crypto');
const { WindowsNativeClient, NativePacketReader } = require('../src/main/windows-native-client');
const { attachInputPort } = require('../src/main/windows-input-process');

function packet(type, payload) {
  const body = type === 1 ? Buffer.from(JSON.stringify(payload)) : payload;
  const header = Buffer.alloc(5);
  header.writeInt32LE(body.length);
  header[4] = type;
  return Buffer.concat([header, body]);
}

class Socket extends EventEmitter {
  constructor() {
    super();
    this.writes = [];
    this.writableLength = 0;
    this.destroyed = false;
  }
  setTimeout() {}
  write(bytes) { this.writes.push(bytes); return true; }
  destroy(error) {
    this.destroyed = true;
    if (error) this.emit('error', error);
    queueMicrotask(() => this.emit('close'));
  }
}

function clientFixture(t) {
  t.mock.method(console, 'warn', () => {});
  const socket = new Socket();
  const key = Buffer.alloc(32, 0xab);
  const client = new WindowsNativeClient({ connect: () => socket, readFile: () => key });
  const messages = [];
  client.on('desktop', (message) => messages.push(message));
  t.after(() => client.stop());
  client.startSession('authorized-session');
  socket.emit('connect');
  const request = JSON.parse(socket.writes[0].subarray(5).toString());
  const proof = createHmac('sha256', key).update(`server:${request.nonce}`).digest('hex');
  return { client, socket, key, messages, request, proof };
}

test('native protocol accepts fragmented packets and rejects oversized or unknown frames before allocating', () => {
  const messages = [];
  const reader = new NativePacketReader((type, payload) => messages.push([type, payload]));
  const frame = Buffer.alloc(19);
  const data = Buffer.concat([packet(1, { t: 'desktop', secure: true }), packet(2, frame)]);
  for (const byte of data) reader.push(Buffer.from([byte]));
  assert.equal(messages.length, 2);
  assert.equal(JSON.parse(messages[0][1]).secure, true);
  assert.deepEqual(messages[1][1], frame);
  for (const [length, type] of [[0, 1], [-1, 1], [8 * 1024 * 1024 + 1, 2], [1, 9]]) {
    const header = Buffer.alloc(5);
    header.writeInt32LE(length);
    header[4] = type;
    assert.throws(() => new NativePacketReader(() => {}).push(header), /Invalid native-host packet/);
  }
});

test('native client authenticates the server before forwarding input or accepting captured desktops', (t) => {
  const { client, socket, key, request, proof, messages } = clientFixture(t);
  assert.equal(request.mac, createHmac('sha256', key).update(`client:${request.nonce}`).digest('hex'));
  assert.equal(client.dispatch('moveMouse', [10, 20]), false);
  socket.emit('data', packet(1, { t: 'authenticated', proof }));
  assert.equal(client.ready, false, 'the session agent must be ready too');
  socket.emit('data', packet(1, { t: 'ready', protocol: 1 }));
  assert.equal(client.ready, true);
  assert.equal(client.dispatch('keyEvent', [{ code: 'ControlLeft', down: true }]), true);
  assert.equal(client.dispatch('mouseButton', [-1200, 1919, 0, false]), true);
  const sent = socket.writes.slice(1).map((buffer) => JSON.parse(buffer.subarray(5)));
  assert.deepEqual(sent, [
    { t: 'key', vk: 0xa2, down: true },
    { t: 'up', x: -1200, y: 1919, btn: 0 },
  ]);
  socket.emit('data', packet(1, { t: 'desktop', secure: true }));
  const frame = Buffer.alloc(20);
  frame.writeInt32LE(-1200, 0);
  frame.writeInt32LE(0, 4);
  frame.writeInt32LE(1200, 8);
  frame.writeInt32LE(1920, 12);
  socket.emit('data', packet(2, frame));
  assert.deepEqual(messages.at(-1).bounds, { x: -1200, y: 0, width: 1200, height: 1920 });
  client.stopSession('authorized-session');
  assert.equal(socket.destroyed, true, 'last authorized session closes the service pipe');
});

test('spoofed native service and malformed frame fail closed with an explicit error', (t) => {
  const { client, socket, messages } = clientFixture(t);
  socket.emit('data', packet(1, { t: 'authenticated', proof: '00'.repeat(32) }));
  assert.equal(socket.destroyed, true);
  assert.equal(client.ready, false);
  assert.match(messages.at(-1).message, /authentication failed/);
  assert.equal(socket.writes.length, 1, 'never send input to an unauthenticated service');
});

test('a missing optional service explains normal control and local UAC approval without exposing paths', (t) => {
  t.mock.method(console, 'warn', () => {});
  const client = new WindowsNativeClient({
    readFile() { throw Object.assign(new Error('missing bridge.key'), { code: 'ENOENT' }); },
    connect() { assert.fail('must not connect before loading installation credentials'); },
  });
  client.startSession('approved');
  assert.equal(client.status.state, 'unavailable');
  assert.match(client.status.message, /Normal remote control is available/);
  assert.match(client.status.message, /approve administrator \(UAC\) prompts directly on the Windows PC/);
  assert.doesNotMatch(client.status.message, /bridge\.key|ENOENT|install\.ps1/);
});

test('native frames require an authorized port session and at most one frame awaits renderer acknowledgement', () => {
  const port = new EventEmitter();
  const delivered = [];
  port.start = () => {};
  port.postMessage = (message) => delivered.push(message);
  const native = new EventEmitter();
  native.status = { t: 'status', state: 'ready' };
  const stopped = [];
  native.startSession = () => {};
  native.stopSession = (id) => stopped.push(id);
  let released = 0;
  attachInputPort(port, { releaseAll: () => { released++; } }, () => [], native);
  const frame = { t: 'frame', jpeg: Buffer.alloc(4) };
  native.emit('desktop', frame);
  assert.equal(delivered.length, 0);
  port.emit('message', { data: { t: 'native:start', sessionId: 'approved' } });
  native.emit('desktop', frame);
  native.emit('desktop', frame);
  assert.equal(delivered.filter((msg) => msg.t === 'frame').length, 1);
  port.emit('message', { data: { t: 'native:frame-ack' } });
  native.emit('desktop', frame);
  assert.equal(delivered.filter((msg) => msg.t === 'frame').length, 2);
  port.emit('close');
  assert.deepEqual(stopped, ['approved']);
  assert.equal(released, 1);
  assert.equal(native.listenerCount('desktop'), 0);
});
