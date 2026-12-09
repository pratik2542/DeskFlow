'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function serveStaticAsset(reqPath, res) {
  const clean = reqPath === '/' ? '/index.html' : reqPath.split('?')[0];
  const safePath = path.normalize(clean).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath)) return false;
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) return false;
  const ext = path.extname(fullPath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(fullPath).pipe(res);
  return true;
}

const DEFAULT_PORT = Number(process.env.PORT || 8787);
const DEFAULT_HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_SECRET = process.env.DESKFLOW_SERVER_SECRET || '';
const DEFAULT_HEARTBEAT_MS = Number(process.env.HEARTBEAT_INTERVAL_MS || 25000);

function normalizeDeviceId(id) {
  return String(id || '').replace(/\D+/g, '').slice(0, 12);
}

function safeSend(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a DeskFlow signaling + fallback relay server.
 * Zero session time limits: maintains active registrations indefinitely with WS heartbeats.
 */
function createSignalingServer(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;
  const serverSecret = options.serverSecret ?? DEFAULT_SECRET;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;

  // Map<deviceId, { ws, deviceId, name, platform, unattendedEnabled, connectedAt, isAlive }>
  const peers = new Map();

  const httpServer = http.createServer((req, res) => {
    const reqUrl = (req.url || '/').split('?')[0];
    if (reqUrl === '/health') {
      const body = JSON.stringify({
        ok: true,
        service: 'deskflow-signaling',
        peers: peers.size,
        uptimeSeconds: Math.floor(process.uptime()),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (reqUrl === '/api/info') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ mode: 'signaling' }));
      return;
    }

    if (serveStaticAsset(reqUrl, res)) return;

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: 8 * 1024 * 1024, // 8MB max frame for optional relay fallback
  });

  const RELAYED_TYPES = new Set([
    'auth-challenge',
    'auth-response',
    'connect-accept',
    'connect-reject',
    'connect-error',
    'webrtc-offer',
    'webrtc-answer',
    'webrtc-ice',
    'relay-mode',
    'relay-frame',
    'relay-control',
    'session-end',
    'session-keepalive',
  ]);

  wss.on('connection', (ws, req) => {
    let registeredId = null;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw, isBinary) => {
      ws.isAlive = true;

      if (isBinary) {
        // Binary frames prefixed with 16-byte header? Keep JSON/binary simple:
        // Currently relay uses JSON or binary with peer pairing if needed; ignore unknown binary.
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        safeSend(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON payload' });
        return;
      }

      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'heartbeat') {
        safeSend(ws, { type: 'heartbeat-ack', ts: Date.now() });
        return;
      }

      if (msg.type === 'register') {
        if (serverSecret) {
          const provided = String(msg.serverSecret || '');
          const a = Buffer.from(provided);
          const b = Buffer.from(serverSecret);
          const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
          if (!valid) {
            safeSend(ws, {
              type: 'register-error',
              code: 'UNAUTHORIZED',
              message: 'Invalid signaling server secret',
            });
            ws.close(4001, 'Unauthorized');
            return;
          }
        }

        const deviceId = normalizeDeviceId(msg.deviceId);
        if (deviceId.length < 6) {
          safeSend(ws, {
            type: 'register-error',
            code: 'INVALID_ID',
            message: 'Device ID must be at least 6 digits',
          });
          return;
        }

        // Replace stale connection with the same deviceId seamlessly on reconnect
        const existing = peers.get(deviceId);
        if (existing && existing.ws !== ws) {
          try {
            existing.ws.close(4000, 'Replaced by newer registration');
          } catch {
            // ignore
          }
        }

        registeredId = deviceId;
        peers.set(deviceId, {
          ws,
          deviceId,
          name: String(msg.name || 'DeskFlow Device').slice(0, 64),
          platform: String(msg.platform || 'unknown').slice(0, 32),
          unattendedEnabled: Boolean(msg.unattendedEnabled),
          connectedAt: Date.now(),
          remoteAddress: req.socket.remoteAddress || '',
        });

        safeSend(ws, {
          type: 'registered',
          deviceId,
          serverTime: Date.now(),
        });
        return;
      }

      if (!registeredId) {
        safeSend(ws, {
          type: 'error',
          code: 'NOT_REGISTERED',
          message: 'Register device before sending signaling messages',
        });
        return;
      }

      if (msg.type === 'check-peer') {
        const targetId = normalizeDeviceId(msg.targetId);
        const peer = peers.get(targetId);
        safeSend(ws, {
          type: 'peer-status',
          targetId,
          online: Boolean(peer && peer.ws.readyState === WebSocket.OPEN),
          name: peer ? peer.name : null,
          platform: peer ? peer.platform : null,
          unattendedEnabled: peer ? peer.unattendedEnabled : false,
        });
        return;
      }

      if (msg.type === 'connect-request') {
        const targetId = normalizeDeviceId(msg.targetId);
        const target = peers.get(targetId);
        if (!target || target.ws.readyState !== WebSocket.OPEN) {
          safeSend(ws, {
            type: 'connect-error',
            sessionId: msg.sessionId,
            targetId,
            code: 'OFFLINE',
            message: `Device ${targetId} is offline or not connected to signaling server.`,
          });
          return;
        }

        const sender = peers.get(registeredId);
        safeSend(target.ws, {
          type: 'connect-request',
          sessionId: msg.sessionId,
          fromId: registeredId,
          fromName: sender ? sender.name : 'Remote Viewer',
          fromPlatform: sender ? sender.platform : 'unknown',
          authMode: msg.authMode === 'interactive' ? 'interactive' : 'unattended',
        });
        return;
      }

      if (RELAYED_TYPES.has(msg.type)) {
        const targetId = normalizeDeviceId(msg.targetId);
        const target = peers.get(targetId);
        if (!target || target.ws.readyState !== WebSocket.OPEN) {
          safeSend(ws, {
            type: 'connect-error',
            sessionId: msg.sessionId,
            targetId,
            code: 'PEER_DISCONNECTED',
            message: `Peer ${targetId} disconnected.`,
          });
          return;
        }

        // Stamp verified fromId so peers cannot spoof identity
        safeSend(target.ws, {
          ...msg,
          fromId: registeredId,
        });
      }
    });

    ws.on('close', () => {
      if (registeredId) {
        const current = peers.get(registeredId);
        if (current && current.ws === ws) {
          peers.delete(registeredId);
        }
      }
    });

    ws.on('error', () => {
      // handled on close
    });
  });

  // Periodic WebSocket ping/pong keeps NAT mappings & proxy timeouts open forever
  const heartbeatTimer = setInterval(() => {
    for (const [id, peer] of peers.entries()) {
      if (peer.ws.readyState !== WebSocket.OPEN) {
        peers.delete(id);
        continue;
      }
      if (peer.ws.isAlive === false) {
        try {
          peer.ws.terminate();
        } catch {
          // ignore
        }
        peers.delete(id);
        continue;
      }
      peer.ws.isAlive = false;
      try {
        peer.ws.ping();
      } catch {
        peers.delete(id);
      }
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  return {
    httpServer,
    wss,
    peers,
    start() {
      return new Promise((resolve) => {
        httpServer.listen(port, host, () => {
          const addr = httpServer.address();
          resolve(addr);
        });
      });
    },
    stop() {
      clearInterval(heartbeatTimer);
      for (const peer of peers.values()) {
        try {
          peer.ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
      peers.clear();
      return new Promise((resolve) => {
        wss.close(() => {
          httpServer.close(() => resolve());
        });
      });
    },
  };
}

if (require.main === module) {
  const srv = createSignalingServer();
  srv.start().then((addr) => {
    console.log(`[DeskFlow Signaling] Listening on ws://${addr.address}:${addr.port}`);
    if (DEFAULT_SECRET) {
      console.log('[DeskFlow Signaling] Server secret protection enabled');
    }
  });

  const shutdown = () => {
    srv.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createSignalingServer,
  normalizeDeviceId,
};
