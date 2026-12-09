'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocket } = require('ws');
const { createSignalingServer } = require('../index');

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8'));
      if (waiters.length > 0) {
        const w = waiters.shift();
        w(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.nextMessage = (timeoutMs = 3000) => {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          res(msg);
        });
      });
    };

    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
    }).on('error', reject);
  });
}

test('signaling server health, registration, and peer-to-peer message routing', async (t) => {
  const srv = createSignalingServer({ port: 0, host: '127.0.0.1', heartbeatIntervalMs: 60000 });
  const addr = await srv.start();
  t.after(() => srv.stop());

  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}`;

  const health = await getJson(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.peers, 0);

  const apiInfo = await getJson(`${baseUrl}/api/info`);
  assert.equal(apiInfo.status, 200);
  assert.equal(apiInfo.json.mode, 'signaling');

  const pwaHtml = await new Promise((resolve, reject) => {
    http.get(`${baseUrl}/`, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  assert.equal(pwaHtml.status, 200);
  assert.match(pwaHtml.body, /DeskFlow/);

  const hostWs = await connectClient(wsUrl);
  const viewerWs = await connectClient(wsUrl);
  t.after(() => {
    hostWs.close();
    viewerWs.close();
  });

  hostWs.send(JSON.stringify({
    type: 'register',
    deviceId: '111 222 333',
    name: 'Home Mac',
    platform: 'darwin',
    unattendedEnabled: true,
  }));
  const hostReg = await hostWs.nextMessage();
  assert.equal(hostReg.type, 'registered');
  assert.equal(hostReg.deviceId, '111222333');

  viewerWs.send(JSON.stringify({
    type: 'register',
    deviceId: '444 555 666',
    name: 'Travel Laptop',
    platform: 'win32',
    unattendedEnabled: false,
  }));
  const viewerReg = await viewerWs.nextMessage();
  assert.equal(viewerReg.type, 'registered');
  assert.equal(viewerReg.deviceId, '444555666');

  // Check peer status
  viewerWs.send(JSON.stringify({ type: 'check-peer', targetId: '111 222 333' }));
  const status = await viewerWs.nextMessage();
  assert.equal(status.online, true);
  assert.equal(status.name, 'Home Mac');
  assert.equal(status.unattendedEnabled, true);

  // Connect request routed with verified fromId
  viewerWs.send(JSON.stringify({
    type: 'connect-request',
    targetId: '111222333',
    fromId: '999999999', // spoof attempt should be overwritten
    sessionId: 'sess-1',
    authMode: 'unattended',
  }));
  const reqMsg = await hostWs.nextMessage();
  assert.equal(reqMsg.type, 'connect-request');
  assert.equal(reqMsg.fromId, '444555666');
  assert.equal(reqMsg.sessionId, 'sess-1');

  // WebRTC offer relay
  viewerWs.send(JSON.stringify({
    type: 'webrtc-offer',
    targetId: '111222333',
    sessionId: 'sess-1',
    sdp: { type: 'offer', sdp: 'v=0...' },
  }));
  const offerMsg = await hostWs.nextMessage();
  assert.equal(offerMsg.type, 'webrtc-offer');
  assert.equal(offerMsg.fromId, '444555666');
  assert.equal(offerMsg.sdp.type, 'offer');

  // Offline peer check
  viewerWs.send(JSON.stringify({
    type: 'connect-request',
    targetId: '777888999',
    sessionId: 'sess-offline',
  }));
  const offlineErr = await viewerWs.nextMessage();
  assert.equal(offlineErr.type, 'connect-error');
  assert.equal(offlineErr.code, 'OFFLINE');
});

test('signaling server enforces optional serverSecret', async (t) => {
  const srv = createSignalingServer({
    port: 0,
    host: '127.0.0.1',
    serverSecret: 'super-secret-token',
    heartbeatIntervalMs: 60000,
  });
  const addr = await srv.start();
  t.after(() => srv.stop());

  const wsUrl = `ws://127.0.0.1:${addr.port}`;
  const badWs = await connectClient(wsUrl);
  badWs.send(JSON.stringify({
    type: 'register',
    deviceId: '123456789',
    serverSecret: 'wrong',
  }));
  const errMsg = await badWs.nextMessage();
  assert.equal(errMsg.type, 'register-error');
  assert.equal(errMsg.code, 'UNAUTHORIZED');

  const goodWs = await connectClient(wsUrl);
  t.after(() => goodWs.close());
  goodWs.send(JSON.stringify({
    type: 'register',
    deviceId: '123456789',
    serverSecret: 'super-secret-token',
  }));
  const okMsg = await goodWs.nextMessage();
  assert.equal(okMsg.type, 'registered');
});
