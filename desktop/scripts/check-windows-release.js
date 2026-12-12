'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { verify, signingEnvironment } = require('./sign-windows');

exports.default = async (context) => {
  if (context.electronPlatformName !== 'win32') return;
  if (process.platform !== 'win32') throw new Error('Signed Windows releases must be built and verified on Windows.');
  signingEnvironment();
  const root = path.join(context.packager.projectDir, 'native', 'windows', 'publish');
  if (fs.existsSync(path.join(root, 'bridge.key'))) throw new Error('Refusing to package a native service bridge key.');
  for (const name of ['DeskFlow.NativeHost.exe', 'DeskFlow.NativeHost.dll']) verify(path.join(root, name));
  if (!fs.existsSync(path.join(root, 'coreclr.dll'))) throw new Error('Missing native service runtime. Use npm run dist:win.');
};
