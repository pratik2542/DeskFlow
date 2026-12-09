'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
} = require('../src/common/protocol');
const { resolveKey } = require('../src/common/keymap');

test('device ID generation and formatting', () => {
  const id = generateDeviceId();
  assert.match(id, /^[1-9]\d{8}$/);
  assert.equal(formatDeviceId(id).replace(/\s+/g, ''), id);
  assert.equal(formatDeviceId('482910374'), '482 910 374');
  assert.equal(normalizeDeviceId('482 910-374'), '482910374');
});

test('scrypt + HMAC challenge-response verification', () => {
  const salt = generateSalt();
  const hash = hashPassword('my-secret-pin-123', salt);
  const nonce = createChallengeNonce();

  const sig = signChallenge(nonce, hash);
  assert.equal(verifyChallenge(nonce, hash, sig), true);

  const wrongHash = hashPassword('wrong-password', salt);
  const badSig = signChallenge(nonce, wrongHash);
  assert.equal(verifyChallenge(nonce, hash, badSig), false);

  assert.equal(verifyChallenge(nonce + '0', hash, sig), false);
});

test('multi-monitor coordinate mapping handles negative offsets and clamping', () => {
  // Secondary monitor positioned to the left of primary (-1920, 0, 1920x1080)
  const leftMonitor = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(mapNormalizedPointToDisplay(0, 0, leftMonitor), { x: -1920, y: 0 });
  assert.deepEqual(mapNormalizedPointToDisplay(1, 1, leftMonitor), { x: -1, y: 1079 });
  assert.deepEqual(mapNormalizedPointToDisplay(0.5, 0.5, leftMonitor), { x: -960, y: 540 });
  // Out-of-bounds values clamp cleanly
  assert.deepEqual(mapNormalizedPointToDisplay(-0.2, 1.5, leftMonitor), { x: -1920, y: 1079 });
});

test('target address parser distinguishes 9-digit IDs from LAN hosts', () => {
  assert.deepEqual(parseTargetAddress('482 910 374'), {
    mode: 'signaling',
    deviceId: '482910374',
    label: '482 910 374',
  });
  assert.deepEqual(parseTargetAddress('192.168.1.42'), {
    mode: 'lan',
    wsUrl: 'ws://192.168.1.42:47770',
    label: '192.168.1.42:47770',
  });
  assert.deepEqual(parseTargetAddress('my-mac.local:48000'), {
    mode: 'lan',
    wsUrl: 'ws://my-mac.local:48000',
    label: 'my-mac.local:48000',
  });
  assert.equal(parseTargetAddress('123'), null);
});

test('browser pure-JS PBKDF2 + HMAC matches Node crypto for mobile PWA auth', () => {
  const mobileCrypto = require('../../server/public/crypto.js');
  const salt = generateSalt();
  const nonce = createChallengeNonce();
  const pw = 'DeskFlow-Phone-Pass-99!';

  const nodeDerived = hashPassword(pw, salt, 'pbkdf2');
  const jsDerived = mobileCrypto.pbkdf2Sha256Hex(pw, salt, 20000, 32);
  assert.equal(jsDerived, nodeDerived);

  const nodeSig = signChallenge(nonce, nodeDerived);
  const jsSig = mobileCrypto.hmacSha256Hex(jsDerived, nonce);
  assert.equal(jsSig, nodeSig);
  assert.equal(verifyChallenge(nonce, nodeDerived, jsSig), true);
});

test('cross-platform keymap resolves keys for macOS, Windows, and Linux', () => {
  assert.equal(resolveKey('KeyA', 'darwin'), 0x00);
  assert.equal(resolveKey('KeyA', 'win32'), 0x41);
  assert.equal(resolveKey('KeyA', 'linux'), 'a');
  assert.equal(resolveKey('Enter', 'darwin'), 0x24);
  assert.equal(resolveKey('Enter', 'win32'), 0x0d);
  assert.equal(resolveKey('Enter', 'linux'), 'Return');
});
