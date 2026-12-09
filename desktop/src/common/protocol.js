'use strict';

const crypto = require('crypto');

function normalizeDeviceId(input) {
  return String(input || '').replace(/\D+/g, '').slice(0, 12);
}

function formatDeviceId(input) {
  const digits = normalizeDeviceId(input);
  if (!digits) return '';
  return digits.replace(/(\d{3})(?=\d)/g, '$1 ').trim();
}

function generateDeviceId() {
  const first = crypto.randomInt(1, 10);
  let rest = '';
  for (let i = 0; i < 8; i++) {
    rest += String(crypto.randomInt(0, 10));
  }
  return `${first}${rest}`;
}

function generateSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPassword(password, salt, alg = 'pbkdf2') {
  if (alg === 'scrypt') {
    return crypto.scryptSync(String(password), String(salt), 32).toString('hex');
  }
  return crypto.pbkdf2Sync(String(password), String(salt), 20000, 32, 'sha256').toString('hex');
}

function createChallengeNonce() {
  return crypto.randomBytes(32).toString('hex');
}

function signChallenge(nonce, passwordHash) {
  return crypto.createHmac('sha256', String(passwordHash)).update(String(nonce)).digest('hex');
}

function verifyChallenge(nonce, passwordHash, signature) {
  if (!nonce || !passwordHash || !signature) return false;
  const expected = signChallenge(nonce, passwordHash);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(signature), 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Maps normalized coordinates (0..1, 0..1) inside the currently streamed display
 * to global virtual desktop coordinates (which can include negative offsets on multi-monitor setups).
 */
function mapNormalizedPointToDisplay(nx, ny, bounds) {
  const clampedX = Math.min(1, Math.max(0, Number(nx) || 0));
  const clampedY = Math.min(1, Math.max(0, Number(ny) || 0));
  const x = Math.round(bounds.x + clampedX * Math.max(1, bounds.width - 1));
  const y = Math.round(bounds.y + clampedY * Math.max(1, bounds.height - 1));
  return { x, y };
}

/**
 * Parses a user target input:
 * - "482 910 374" -> { mode: 'signaling', deviceId: '482910374' }
 * - "192.168.1.50" or "192.168.1.50:47770" or "mac.local" -> { mode: 'lan', wsUrl: 'ws://...' }
 */
function parseTargetAddress(rawInput, defaultLanPort = 47770) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    return { mode: 'lan', wsUrl: trimmed, label: trimmed };
  }

  // IPv4, hostname with dot, or host:port
  const looksLikeHost = trimmed.includes('.') || trimmed.includes(':') || /^[a-zA-Z]/.test(trimmed);
  if (looksLikeHost) {
    const hasPort = /:\d+$/.test(trimmed);
    const hostPort = hasPort ? trimmed : `${trimmed}:${defaultLanPort}`;
    return { mode: 'lan', wsUrl: `ws://${hostPort}`, label: hostPort };
  }

  const digits = normalizeDeviceId(trimmed);
  if (digits.length >= 6) {
    return { mode: 'signaling', deviceId: digits, label: formatDeviceId(digits) };
  }

  return null;
}

module.exports = {
  normalizeDeviceId,
  formatDeviceId,
  generateDeviceId,
  generateSalt,
  hashPassword,
  createChallengeNonce,
  signChallenge,
  verifyChallenge,
  mapNormalizedPointToDisplay,
  parseTargetAddress,
};
