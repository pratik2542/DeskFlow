'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function signingEnvironment(env = process.env) {
  const tool = env.DESKFLOW_SIGNTOOL;
  const certificate = env.DESKFLOW_CERT_SHA1;
  if (env.DESKFLOW_SIGNING_PROVIDER === 'signpath') {
    if (!tool || !fs.existsSync(tool)) throw new Error('DESKFLOW_SIGNTOOL must point to the Windows SDK signtool.exe');
    require('./sign-signpath').signingEnvironment(env);
    return { tool };
  }
  if (env.DESKFLOW_SIGNING_PROVIDER && env.DESKFLOW_SIGNING_PROVIDER !== 'local')
    throw new Error('Unknown DeskFlow signing provider.');
  if (!tool || !certificate || !/^[a-f0-9]{40}$/i.test(certificate)) {
    throw new Error('Windows releases require DESKFLOW_SIGNTOOL and DESKFLOW_CERT_SHA1 for a trusted publisher certificate in the Windows certificate store. Unsigned releases are not supported.');
  }
  if (!fs.existsSync(tool)) throw new Error('DESKFLOW_SIGNTOOL does not point to the Windows SDK signtool.exe');
  return { tool, certificate };
}

function verify(file) {
  const { tool } = signingEnvironment();
  execFileSync(tool, ['verify', '/pa', '/all', file], { stdio: 'inherit' });
}

function sign(input) {
  const file = typeof input === 'string' ? input : input && input.path;
  if (typeof file !== 'string' || !file)
    throw new TypeError('Windows signing requires an executable file path.');
  const { tool, certificate } = signingEnvironment();
  if (process.env.DESKFLOW_SIGNING_PROVIDER === 'signpath') {
    if (require('node:path').basename(file) === 'elevate.exe') return verify(file);
    return require('./sign-signpath').sign(file, verify).then(() => verify(file));
  }
  execFileSync(tool, ['sign', '/sha1', certificate, '/fd', 'SHA256',
    '/tr', 'http://timestamp.digicert.com', '/td', 'SHA256', file], { stdio: 'inherit' });
  verify(file);
}

exports.default = async (configuration) => sign(configuration.path);
exports.sign = sign;
exports.verify = verify;
exports.signingEnvironment = signingEnvironment;
