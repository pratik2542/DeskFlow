'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { safeStorage } = require('electron');
const {
  generateDeviceId,
  generateSalt,
  hashPassword,
  normalizeDeviceId,
} = require('../common/protocol');

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

class ConfigStore {
  constructor(userDataPath) {
    this.filePath = path.join(userDataPath, 'deskflow-config.json');
    this.data = this.load();
  }

  load() {
    let existing = {};
    try {
      if (fs.existsSync(this.filePath)) {
        existing = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      }
    } catch {
      existing = {};
    }

    const defaults = {
      deviceId: generateDeviceId(),
      deviceName: os.hostname().replace(/\.local$/i, ''),
      unattendedEnabled: false,
      passwordSalt: '',
      passwordHash: '',
      passwordAlg: 'pbkdf2',
      signalingUrl: '',
      serverSecret: '',
      turnUrl: '',
      turnUsername: '',
      turnCredential: '',
      lanPort: 47770,
      lanDiscoveryEnabled: true,
      preventSleepDuringSession: true,
      minimizeToTray: true,
      autoMinimizeHost: true,
      openAtLogin: false,
      mapMacCmdToCtrlOnWin: true,
      savedDesks: [],
    };

    const merged = { ...defaults, ...existing };
    merged.deviceId = normalizeDeviceId(merged.deviceId) || generateDeviceId();
    if (!Array.isArray(merged.savedDesks)) merged.savedDesks = [];

    this.data = merged;
    this.save();
    return merged;
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), { mode: 0o600 });
  }

  getPublicConfig() {
    const iceServers = [...DEFAULT_ICE_SERVERS];
    if (this.data.turnUrl) {
      const turnEntry = { urls: this.data.turnUrl };
      if (this.data.turnUsername) turnEntry.username = this.data.turnUsername;
      if (this.data.turnCredential) turnEntry.credential = this.data.turnCredential;
      iceServers.push(turnEntry);
    }

    return {
      deviceId: this.data.deviceId,
      deviceName: this.data.deviceName,
      unattendedEnabled: this.data.unattendedEnabled,
      hasPassword: Boolean(this.data.passwordHash),
      signalingUrl: this.data.signalingUrl,
      serverSecret: this.data.serverSecret,
      turnUrl: this.data.turnUrl,
      turnUsername: this.data.turnUsername,
      turnCredential: this.data.turnCredential,
      iceServers,
      lanPort: this.data.lanPort,
      lanDiscoveryEnabled: this.data.lanDiscoveryEnabled,
      preventSleepDuringSession: this.data.preventSleepDuringSession,
      minimizeToTray: this.data.minimizeToTray,
      autoMinimizeHost: this.data.autoMinimizeHost,
      openAtLogin: this.data.openAtLogin,
      mapMacCmdToCtrlOnWin: this.data.mapMacCmdToCtrlOnWin,
      savedDesks: this.data.savedDesks.map((d) => ({
        target: d.target,
        label: d.label,
        platform: d.platform || 'unknown',
        hasSavedPassword: Boolean(d.encPassword || d.plainFallback),
        lastConnectedAt: d.lastConnectedAt || 0,
      })),
    };
  }

  update(patch) {
    const allowed = [
      'deviceName',
      'unattendedEnabled',
      'signalingUrl',
      'serverSecret',
      'turnUrl',
      'turnUsername',
      'turnCredential',
      'lanPort',
      'lanDiscoveryEnabled',
      'preventSleepDuringSession',
      'minimizeToTray',
      'autoMinimizeHost',
      'openAtLogin',
      'mapMacCmdToCtrlOnWin',
    ];
    for (const key of allowed) {
      if (key in patch) {
        this.data[key] = patch[key];
      }
    }
    if (this.data.unattendedEnabled && !this.data.passwordHash) {
      this.data.unattendedEnabled = false;
    }
    this.save();
    return this.getPublicConfig();
  }

  setUnattendedPassword(password) {
    const clean = String(password || '');
    if (!clean) {
      this.data.passwordSalt = '';
      this.data.passwordHash = '';
      this.data.passwordAlg = 'pbkdf2';
      this.data.unattendedEnabled = false;
    } else {
      const salt = generateSalt();
      this.data.passwordSalt = salt;
      this.data.passwordAlg = 'pbkdf2';
      this.data.passwordHash = hashPassword(clean, salt, 'pbkdf2');
      this.data.unattendedEnabled = true;
    }
    this.save();
    return this.getPublicConfig();
  }

  getPasswordSecrets() {
    return {
      salt: this.data.passwordSalt,
      hash: this.data.passwordHash,
      alg: this.data.passwordAlg || 'scrypt',
    };
  }

  encryptSecret(text) {
    if (!text) return { encPassword: '', plainFallback: '' };
    try {
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        return {
          encPassword: safeStorage.encryptString(text).toString('base64'),
          plainFallback: '',
        };
      }
    } catch {
      // fall through
    }
    return {
      encPassword: '',
      plainFallback: Buffer.from(text, 'utf8').toString('base64'),
    };
  }

  decryptSecret(entry) {
    if (!entry) return '';
    if (entry.encPassword) {
      try {
        if (safeStorage && safeStorage.isEncryptionAvailable()) {
          return safeStorage.decryptString(Buffer.from(entry.encPassword, 'base64'));
        }
      } catch {
        return '';
      }
    }
    if (entry.plainFallback) {
      return Buffer.from(entry.plainFallback, 'base64').toString('utf8');
    }
    return '';
  }

  saveDesk({ target, label, platform, password }) {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) return this.getPublicConfig();

    const idx = this.data.savedDesks.findIndex((d) => d.target === cleanTarget);
    const existing = idx >= 0 ? this.data.savedDesks[idx] : {};
    let secretFields = {
      encPassword: existing.encPassword || '',
      plainFallback: existing.plainFallback || '',
    };
    if (typeof password === 'string' && password.length > 0) {
      secretFields = this.encryptSecret(password);
    } else if (password === null) {
      secretFields = { encPassword: '', plainFallback: '' };
    }

    const updated = {
      target: cleanTarget,
      label: String(label || existing.label || cleanTarget).slice(0, 64),
      platform: platform || existing.platform || 'unknown',
      lastConnectedAt: Date.now(),
      ...secretFields,
    };

    if (idx >= 0) {
      this.data.savedDesks[idx] = updated;
    } else {
      this.data.savedDesks.unshift(updated);
    }
    this.data.savedDesks.sort((a, b) => (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0));
    this.data.savedDesks = this.data.savedDesks.slice(0, 20);
    this.save();
    return this.getPublicConfig();
  }

  removeDesk(target) {
    this.data.savedDesks = this.data.savedDesks.filter((d) => d.target !== target);
    this.save();
    return this.getPublicConfig();
  }

  getDeskPassword(target) {
    const entry = this.data.savedDesks.find((d) => d.target === target);
    return this.decryptSecret(entry);
  }
}

module.exports = { ConfigStore };
