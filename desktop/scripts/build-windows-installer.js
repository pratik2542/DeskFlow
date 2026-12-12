'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sign, signingEnvironment } = require('./sign-windows');

const root = path.resolve(__dirname, '..');
if (process.platform !== 'win32') {
  throw new Error('Build the signed Windows installer on a Windows machine with its publisher signing identity.');
}
const project = path.join(root, 'native', 'windows', 'DeskFlow.NativeHost.csproj');
const output = path.join(root, 'native', 'windows', 'publish');
function run(program, args) {
  execFileSync(program, args, { cwd: root, stdio: 'inherit' });
}
async function build() {
  signingEnvironment();
  run('dotnet', ['run', '--project', 'native/windows/tests/NativeHost.Tests.csproj', '-c', 'Release']);
  run('dotnet', ['publish', project, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
    '-o', output, '-p:DebugType=None', '-p:DebugSymbols=false']);
  for (const name of ['DeskFlow.NativeHost.exe', 'DeskFlow.NativeHost.dll']) await sign(path.join(output, name));
  run(process.execPath, ['scripts/sync-pwa.js']);
  run(process.execPath, [require.resolve('electron-builder/cli.js'), '--win', '--x64', '--publish', 'never']);
}

build().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
