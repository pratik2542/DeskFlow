'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;

  // Skip ad-hoc resigning if electron-builder already has a real Developer ID identity
  if (process.env.CSC_LINK || process.env.CSC_NAME) return;

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);
  const macInputPath = path.join(appPath, 'Contents', 'Resources', 'native', 'bin', 'mac-input');

  console.log(`[afterPack] Sealing ad-hoc signature for ${appPath}`);
  try {
    execFileSync('codesign', ['--force', '--sign', '-', macInputPath], { stdio: 'inherit' });
  } catch {
    // ignore if missing
  }
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
};
