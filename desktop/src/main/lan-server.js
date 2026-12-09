'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const dgram = require('dgram');
const { WebSocketServer, WebSocket } = require('ws');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function resolvePwaDir() {
  const devServerPublic = path.resolve(__dirname, '..', '..', '..', 'server', 'public');
  if (fs.existsSync(devServerPublic)) return devServerPublic;
  const localAssets = path.resolve(__dirname, '..', '..', 'assets', 'pwa');
  if (fs.existsSync(localAssets)) return localAssets;
  if (process.resourcesPath) {
    const resPwa = path.join(process.resourcesPath, 'pwa');
    if (fs.existsSync(resPwa)) return resPwa;
  }
  return null;
}

const LAN_DISCOVERY_PORT = 47771;
const MAGIC = 'DESKFLOW_BEACON_V1';

function getLocalIPv4Addresses() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, oct) => ((acc << 8) | (Number(oct) & 255)) >>> 0, 0);
}

function intToIpv4(num) {
  return [(num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255].join('.');
}

function getBroadcastAddresses() {
  const targets = new Set(['255.255.255.255']);
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal && addr.netmask) {
        const ipInt = ipv4ToInt(addr.address);
        const maskInt = ipv4ToInt(addr.netmask);
        const bcast = (ipInt | (~maskInt >>> 0)) >>> 0;
        targets.add(intToIpv4(bcast));
      }
    }
  }
  return Array.from(targets);
}

/**
 * Provides zero-config LAN direct WebSocket signaling + UDP LAN auto-discovery.
 * When both PCs are on the same home Wi-Fi/LAN, they find each other automatically
 * and connect directly without needing any external server.
 */
class LanBridge {
  constructor({ port = 47770, getDeviceInfo, onHostMessage }) {
    this.port = port;
    this.getDeviceInfo = getDeviceInfo;
    this.onHostMessage = onHostMessage;
    this.httpServer = null;
    this.wss = null;
    this.udp = null;
    this.beaconTimer = null;
    this.pruneTimer = null;
    this.clients = new Map(); // clientId -> ws
    this.discoveredPeers = new Map(); // deviceId -> peerInfo
  }

  start() {
    this.startWebSocketServer();
    this.startUdpDiscovery();
  }

  startWebSocketServer() {
    if (this.wss) return;
    const pwaDir = resolvePwaDir();

    this.httpServer = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      if (reqPath === '/api/info') {
        const info = this.getDeviceInfo();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(
          JSON.stringify({
            mode: 'lan-host',
            deviceId: info.deviceId,
            deviceName: info.deviceName,
            platform: process.platform,
            unattendedEnabled: Boolean(info.unattendedEnabled),
          })
        );
        return;
      }

      if (pwaDir) {
        const clean = reqPath === '/' ? '/index.html' : reqPath;
        const safePath = path.normalize(clean).replace(/^(\.\.[/\\])+/, '');
        const fullPath = path.join(pwaDir, safePath);
        if (fullPath.startsWith(pwaDir) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          const ext = path.extname(fullPath);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
          });
          fs.createReadStream(fullPath).pipe(res);
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('DeskFlow LAN Host');
    });

    try {
      this.httpServer.on('error', (err) => {
        console.warn('[LanBridge] HTTP/WS listen error on port', this.port, err.message);
      });
      this.wss = new WebSocketServer({ server: this.httpServer, maxPayload: 8 * 1024 * 1024 });
      this.httpServer.listen(this.port, '0.0.0.0');
    } catch (err) {
      console.warn('[LanBridge] Could not bind port', this.port, err.message);
      return;
    }

    this.wss.on('connection', (ws) => {
      const clientId = `lan-${Math.random().toString(36).slice(2, 10)}`;
      this.clients.set(clientId, ws);

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'heartbeat') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'heartbeat-ack', ts: Date.now() }));
          }
          return;
        }
        // Tag message with local LAN clientId so host replies route back cleanly
        this.onHostMessage({
          ...msg,
          fromId: msg.fromId || clientId,
          _lanClientId: clientId,
        });
      });

      ws.on('close', () => {
        this.clients.delete(clientId);
        this.onHostMessage({
          type: 'lan-client-disconnected',
          fromId: clientId,
          _lanClientId: clientId,
        });
      });

      ws.on('error', () => {
        this.clients.delete(clientId);
      });
    });

    this.wss.on('error', (err) => {
      console.warn('[LanBridge] WS error:', err.message);
    });
  }

  sendToLanClient(clientId, payload) {
    const ws = this.clients.get(clientId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  startUdpDiscovery() {
    if (this.udp) return;
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.udp = sock;

      sock.on('message', (buf, rinfo) => {
        let data;
        try {
          data = JSON.parse(buf.toString('utf8'));
        } catch {
          return;
        }
        if (!data || data.magic !== MAGIC) return;
        const self = this.getDeviceInfo();
        if (!data.deviceId || data.deviceId === self.deviceId) return;

        this.discoveredPeers.set(data.deviceId, {
          deviceId: data.deviceId,
          name: data.name || 'DeskFlow PC',
          platform: data.platform || 'unknown',
          unattendedEnabled: Boolean(data.unattendedEnabled),
          ip: rinfo.address,
          port: data.port || this.port,
          wsUrl: `ws://${rinfo.address}:${data.port || this.port}`,
          lastSeenAt: Date.now(),
        });
      });

      sock.on('error', () => {
        // Ignore UDP errors in restricted environments
      });

      sock.bind(LAN_DISCOVERY_PORT, () => {
        try {
          sock.setBroadcast(true);
        } catch {
          // ignore
        }
        this.broadcastBeacon();
      });

      this.beaconTimer = setInterval(() => this.broadcastBeacon(), 4000);
      this.pruneTimer = setInterval(() => {
        const cutoff = Date.now() - 13000;
        for (const [id, peer] of this.discoveredPeers.entries()) {
          if (peer.lastSeenAt < cutoff) this.discoveredPeers.delete(id);
        }
      }, 5000);
    } catch {
      // Ignore if UDP socket unavailable
    }
  }

  broadcastBeacon() {
    if (!this.udp) return;
    const info = this.getDeviceInfo();
    if (!info.lanDiscoveryEnabled) return;
    const payload = Buffer.from(
      JSON.stringify({
        magic: MAGIC,
        deviceId: info.deviceId,
        name: info.deviceName,
        platform: process.platform,
        unattendedEnabled: info.unattendedEnabled,
        port: this.port,
      })
    );
    for (const target of getBroadcastAddresses()) {
      try {
        this.udp.send(payload, 0, payload.length, LAN_DISCOVERY_PORT, target);
      } catch {
        // ignore unreachable interface broadcast
      }
    }
  }

  getPeers() {
    return Array.from(this.discoveredPeers.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  }

  stop() {
    if (this.beaconTimer) clearInterval(this.beaconTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.udp) {
      try {
        this.udp.close();
      } catch {
        // ignore
      }
      this.udp = null;
    }
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // ignore
      }
      this.wss = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {
        // ignore
      }
      this.httpServer = null;
    }
    this.clients.clear();
  }
}

module.exports = { LanBridge, getLocalIPv4Addresses };
