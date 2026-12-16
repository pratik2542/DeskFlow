'use strict';

const { beforePack, win, nsis, ...shared } = require('../package.json').build;

module.exports = {
  ...shared,
  extends: null,
  beforePack() {
    require.resolve('@koromix/koffi-win32-x64/win32_x64/koffi.node');
  },
  directories: { buildResources: 'assets', output: 'dist/standard-windows' },
  win: {
    icon: win.icon,
    target: ['nsis', 'zip'],
    requestedExecutionLevel: 'asInvoker',
    signExecutable: false,
    artifactName: 'DeskFlow-Standard-${version}-windows-${arch}.${ext}',
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: true,
    runAfterFinish: false,
    artifactName: 'DeskFlow-Standard-${version}-windows-${arch}-setup.${ext}',
  },
};
