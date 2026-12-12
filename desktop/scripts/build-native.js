'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const binDir = path.join(rootDir, 'native', 'bin');
fs.mkdirSync(binDir, { recursive: true });

if (process.platform === 'darwin') {
  const src = path.join(rootDir, 'native', 'mac-input.swift');
  const out = path.join(binDir, 'mac-input');
  console.log('[DeskFlow] Compiling macOS CoreGraphics input daemon...');
  execFileSync(
    'swiftc',
    ['-O', '-module-cache-path', '/tmp/deskflow-swift-cache', src, '-o', out],
    { stdio: 'inherit' }
  );
  fs.chmodSync(out, 0o755);
  console.log(`[DeskFlow] Built native mac-input at ${out}`);
} else {
  // The optional Windows service is built explicitly with native/windows/build.ps1.
  // Ordinary Windows input uses the Koffi fallback without a compiled helper.
  console.log(`[DeskFlow] No native binary compilation needed on ${process.platform}`);
}
