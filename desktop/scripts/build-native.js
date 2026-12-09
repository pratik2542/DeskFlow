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
} else if (process.platform === 'win32') {
  const src = path.join(rootDir, 'native', 'win-input.cs');
  const out = path.join(binDir, 'win-input.exe');
  const winDir = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  const csc = candidates.find((p) => fs.existsSync(p));
  if (csc) {
    console.log('[DeskFlow] Compiling Windows native SendInput daemon...');
    execFileSync(csc, ['/nologo', '/optimize+', `/out:${out}`, src], { stdio: 'inherit' });
    console.log(`[DeskFlow] Built native win-input.exe at ${out}`);
  } else {
    console.warn('[DeskFlow] csc.exe not found; runtime will use PowerShell fallback');
  }
} else {
  console.log(`[DeskFlow] No native compilation needed on ${process.platform}`);
}
