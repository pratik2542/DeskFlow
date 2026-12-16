'use strict';

const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const { resolveKey } = require('../common/keymap');

const MAX_PAYLOAD = 8 * 1024 * 1024;
const PIPE = '\\\\.\\pipe\\DeskFlow.NativeHost.v1';

class NativePacketReader {
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.header = Buffer.alloc(5);
    this.headerOffset = 0;
    this.payload = null;
    this.payloadOffset = 0;
  }

  push(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.payload) {
        const count = Math.min(5 - this.headerOffset, chunk.length - offset);
        chunk.copy(this.header, this.headerOffset, offset, offset + count);
        this.headerOffset += count;
        offset += count;
        if (this.headerOffset !== 5) continue;
        const length = this.header.readInt32LE(0);
        if (length < 1 || length > MAX_PAYLOAD || ![1, 2].includes(this.header[4])) {
          throw new Error('Invalid native-host packet header');
        }
        this.payload = Buffer.allocUnsafe(length);
        this.payloadOffset = 0;
      }
      const count = Math.min(this.payload.length - this.payloadOffset, chunk.length - offset);
      chunk.copy(this.payload, this.payloadOffset, offset, offset + count);
      offset += count;
      this.payloadOffset += count;
      if (this.payloadOffset === this.payload.length) {
        const payload = this.payload;
        const type = this.header[4];
        this.payload = null;
        this.headerOffset = 0;
        this.onPacket(type, payload);
      }
    }
  }
}

class WindowsNativeClient extends EventEmitter {
  constructor({ connect = net.createConnection, readFile = fs.readFileSync } = {}) {
    super();
    this.connect = connect;
    this.readFile = readFile;
    this.socket = null;
    this.ready = false;
    this.authenticated = false;
    this.secure = false;
    this.lastFrameAt = 0;
    this.heartbeat = null;
    this.sessions = new Set();
    this.status = { t: 'status', state: 'idle' };
  }

  report(state, message) {
    this.status = { t: 'status', state, message };
    if (message) console.warn('[NativeHost]', message);
    this.emit('desktop', this.status);
  }

  startSession(id) {
    this.sessions.add(id);
    if (this.socket) return;
    let key;
    try {
      key = this.readFile(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'DeskFlowNativeHost', 'bridge.key'));
      if (key.length !== 32) throw new Error('Invalid native-host installation key');
    } catch (error) {
      const message = error.code === 'ENOENT'
        ? 'Protected Windows desktop support is not installed. Normal remote control is available; approve administrator (UAC) prompts directly on the Windows PC.'
        : error.code === 'EACCES' || error.code === 'EPERM'
          ? 'Windows denied access to DeskFlow system support. Approve its administrator launch prompt or repair it with the trusted setup wizard.'
          : `Windows system support is unavailable: ${error.message}. Repair it with the trusted DeskFlow setup wizard.`;
      this.report('unavailable', message);
      return;
    }
    const nonce = randomBytes(32).toString('hex');
    const sign = (domain) => createHmac('sha256', key).update(`${domain}:${nonce}`).digest();
    const socket = this.connect(PIPE);
    this.socket = socket;
    this.authenticated = false;
    this.report('connecting');
    socket.setTimeout(5000, () => socket.destroy(new Error('Native service handshake or heartbeat timed out')));
    const reader = new NativePacketReader((type, payload) => {
      if (!this.authenticated) {
        if (type !== 1) throw new Error('Native service sent data before authenticating');
        const reply = JSON.parse(payload.toString('utf8'));
        const proof = typeof reply.proof === 'string' && /^[a-f0-9]{64}$/i.test(reply.proof)
          ? Buffer.from(reply.proof, 'hex') : Buffer.alloc(0);
        const expected = sign('server');
        if (reply.t !== 'authenticated' || proof.length !== expected.length || !timingSafeEqual(proof, expected)) {
          throw new Error('Native service authentication failed');
        }
        this.authenticated = true;
        return;
      }
      if (type === 1) {
        const message = JSON.parse(payload.toString('utf8'));
        if (message.t === 'ready') {
          if (message.protocol !== 1) throw new Error('Unsupported Windows native-host protocol');
          this.ready = true;
          socket.setTimeout(0);
          this.heartbeat = setInterval(() => {
            try {
              if (this.secure && Date.now() - this.lastFrameAt > 3000) {
                throw new Error('Protected-desktop capture stalled; disconnecting to prevent blind input');
              }
              this.send({ t: 'heartbeat' });
            }
            catch (error) { socket.destroy(error); }
          }, 1000);
          this.report('ready');
        } else if (message.t === 'error') {
          throw new Error(`Native desktop agent: ${message.message}`);
        } else if (message.t === 'desktop') {
          this.secure = message.secure === true;
          this.lastFrameAt = Date.now();
          this.emit('desktop', { t: 'desktop', secure: message.secure === true });
        } else {
          throw new Error(`Unknown native-host message: ${message.t}`);
        }
      } else {
        if (!this.ready || payload.length <= 16) throw new Error('Invalid native desktop frame');
        const bounds = {
          x: payload.readInt32LE(0), y: payload.readInt32LE(4),
          width: payload.readInt32LE(8), height: payload.readInt32LE(12),
        };
        if (bounds.width <= 0 || bounds.height <= 0 || bounds.width * bounds.height > 32_000_000) {
          throw new Error('Invalid native desktop dimensions');
        }
        this.lastFrameAt = Date.now();
        this.emit('desktop', { t: 'frame', bounds, jpeg: payload.subarray(16) });
      }
    });
    socket.on('connect', () => {
      if (this.socket === socket) this.send({ t: 'start', nonce, mac: sign('client').toString('hex') });
    });
    socket.on('data', (data) => {
      try { reader.push(data); }
      catch (error) { socket.destroy(error); }
    });
    socket.on('error', (error) => {
      if (this.socket === socket) this.report('failed', error.message);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      clearInterval(this.heartbeat);
      this.heartbeat = null;
      this.ready = false;
      this.secure = false;
      this.authenticated = false;
      this.socket = null;
      if (this.sessions.size && this.status.state !== 'failed') {
        this.report('failed', 'Native desktop connection closed. Disconnect and reconnect the remote session.');
      }
    });
  }

  send(command) {
    if (!this.socket || this.socket.destroyed) throw new Error('Native service is disconnected');
    if (this.socket.writableLength > 65536) {
      this.socket.destroy(new Error('Native input backlog exceeded; releasing inputs'));
      throw new Error('Native input backlog exceeded');
    }
    const payload = Buffer.from(JSON.stringify(command));
    if (payload.length > 4096) throw new Error('Native input packet too large');
    const header = Buffer.alloc(5);
    header.writeInt32LE(payload.length, 0);
    header[4] = 1;
    this.socket.write(Buffer.concat([header, payload]));
  }

  dispatch(method, args) {
    if (!this.ready) return false;
    let command;
    switch (method) {
      case 'moveMouse': command = { t: 'move', x: args[0], y: args[1] }; break;
      case 'mouseButton': command = { t: args[3] ? 'down' : 'up', x: args[0], y: args[1], btn: args[2] }; break;
      case 'wheel': command = { t: 'wheel', dx: args[0], dy: args[1] }; break;
      case 'keyEvent': {
        const event = args[0];
        const vk = resolveKey(event.code, 'win32');
        if (vk === null || vk === undefined) return true;
        command = { t: 'key', vk, down: event.down };
        break;
      }
      case 'releaseAll': command = { t: 'release_all' }; break;
      default: throw new Error(`Unsupported native input method: ${method}`);
    }
    this.send(command);
    return true;
  }

  stopSession(id) {
    this.sessions.delete(id);
    if (!this.sessions.size) this.stop();
  }

  stop() {
    this.sessions.clear();
    this.ready = false;
    this.secure = false;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.report('idle');
  }
}

module.exports = { WindowsNativeClient, NativePacketReader };
