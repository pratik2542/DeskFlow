'use strict';

const fs = require('fs');
const path = require('path');

const srcDir = path.resolve(__dirname, '..', '..', 'server', 'public');
const dstDir = path.resolve(__dirname, '..', 'assets', 'pwa');
const nativeBinDir = path.resolve(__dirname, '..', 'native', 'bin');

fs.mkdirSync(nativeBinDir, { recursive: true });

if (fs.existsSync(srcDir)) {
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    const srcFile = path.join(srcDir, name);
    if (fs.statSync(srcFile).isFile()) {
      fs.copyFileSync(srcFile, path.join(dstDir, name));
    }
  }
  console.log(`[DeskFlow] Synced PWA assets to ${dstDir}`);
}
