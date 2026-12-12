'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function signingFixture(env, verifyFails = false) {
  const calls = [];
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../scripts/sign-windows.js'), 'utf8'), {
    exports, process: { env },
    require(name) {
      if (name === 'node:fs') return { existsSync: () => true };
      if (name === 'node:child_process') return {
        execFileSync(tool, args) {
          calls.push({ tool, args });
          if (verifyFails && args[0] === 'verify') throw new Error('Untrusted publisher');
        },
      };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  return { sign: exports.sign, calls };
}

test('Windows signing refuses missing or malformed publisher identity before invoking any tool', () => {
  for (const env of [{}, { DESKFLOW_SIGNTOOL: 'signtool.exe', DESKFLOW_CERT_SHA1: 'bad' }]) {
    const { sign, calls } = signingFixture(env);
    assert.throws(() => sign('DeskFlow.exe'), /Unsigned releases are not supported/);
    assert.equal(calls.length, 0);
  }
});

test('Windows release signs each requested executable and fails if Windows does not trust the result', async () => {
  const env = { DESKFLOW_SIGNTOOL: 'C:\\SDK\\signtool.exe', DESKFLOW_CERT_SHA1: 'ab'.repeat(20) };
  const { sign, calls } = signingFixture(env);
  sign('DeskFlow Setup.exe');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[0], 'sign');
  assert.equal(calls[0].args.at(-1), 'DeskFlow Setup.exe');
  assert.equal(calls[0].args[calls[0].args.indexOf('/sha1') + 1], env.DESKFLOW_CERT_SHA1);
  assert.deepEqual(Array.from(calls[1].args), ['verify', '/pa', '/all', 'DeskFlow Setup.exe']);
  const invalid = signingFixture(env, true);
  assert.throws(() => invalid.sign('DeskFlow.NativeHost.exe'), /Untrusted publisher/);
});

test('electron-builder signing hook accepts its configuration object', () => {
  const env = { DESKFLOW_SIGNTOOL: 'C:\\SDK\\signtool.exe', DESKFLOW_CERT_SHA1: 'ab'.repeat(20) };
  const { sign, calls } = signingFixture(env);
  sign({ path: 'DeskFlow.exe', hash: 'sha256' });
  assert.equal(calls[0].args.at(-1), 'DeskFlow.exe');
  assert.throws(() => sign({ hash: 'sha256' }), /executable file path/);
});

function signpathFixture(t, configured = true) {
  const os = require('node:os');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deskflow-signpath-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'DeskFlow.exe');
  fs.writeFileSync(file, 'original');
  const env = configured ? {
    GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted',
    SIGNPATH_API_TOKEN: 'test-token', SIGNPATH_ORGANIZATION_ID: 'test-organization',
    SIGNPATH_PROJECT_SLUG: 'deskflow', SIGNPATH_SIGNING_POLICY_SLUG: 'test-policy',
    SIGNPATH_ARTIFACT_CONFIGURATION_SLUG: 'test-configuration',
    DESKFLOW_SIGNPATH_ACTION: __filename, GITHUB_TOKEN: 'test-github-token',
    GITHUB_RUN_ID: 'test-run', GITHUB_REPOSITORY: 'test/deskflow',
    ACTIONS_RUNTIME_TOKEN: 'test-runtime-token', ACTIONS_RESULTS_URL: 'https://example.invalid',
  } : {};
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../scripts/sign-signpath.js'), 'utf8'), {
    exports, process: { env }, require, Number, Error,
  });
  return { sign: exports.sign, file };
}

test('SignPath rejects missing approval/runtime before uploading anything', async (t) => {
  const { sign, file } = signpathFixture(t, false);
  await assert.rejects(sign(file, () => assert.fail('must not verify'), {
    uploadArtifact: () => assert.fail('must not upload'),
  }), /approved project/);
});

test('SignPath uploads provenance artifact and verifies returned binary before replacing it', async (t) => {
  const { sign, file } = signpathFixture(t);
  const calls = [];
  await sign(file, signed => {
    calls.push('verify');
    assert.equal(fs.readFileSync(signed, 'utf8'), 'signed');
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  }, {
    async uploadArtifact(name, input) {
      assert.match(name, /^deskflow-signing-input-/);
      assert.equal(input, file);
      calls.push('upload');
      return { id: 42 };
    },
    async runAction(action, env) {
      assert.equal(action, __filename);
      assert.equal(env['INPUT_GITHUB-ARTIFACT-ID'], '42');
      assert.match(env['INPUT_CONNECTOR-URL'], /^https:\/\/pipelineconnector\.connectors\.signpath\.io\//);
      assert.equal(env['INPUT_DOWNLOAD-SIGNED-ARTIFACT-TIMEOUT-IN-SECONDS'], '300');
      calls.push('sign');
      const output = env['INPUT_OUTPUT-ARTIFACT-DIRECTORY'];
      fs.mkdirSync(output);
      fs.writeFileSync(path.join(output, path.basename(file)), 'signed');
    },
  });
  assert.deepEqual(calls, ['upload', 'sign', 'verify']);
  assert.equal(fs.readFileSync(file, 'utf8'), 'signed');
});

test('failed SignPath requests, missing artifacts and invalid signatures preserve the original binary', async (t) => {
  for (const failure of ['request', 'missing', 'trust', 'id']) {
    const { sign, file } = signpathFixture(t);
    await assert.rejects(sign(file, () => { throw new Error('invalid trust'); }, {
      async uploadArtifact() { return { id: failure === 'id' ? undefined : 42 }; },
      async runAction(action, env) {
        if (failure === 'request') throw new Error('request rejected');
        if (failure === 'id') assert.fail('must not request signing without artifact ID');
        if (failure === 'trust') {
          const output = env['INPUT_OUTPUT-ARTIFACT-DIRECTORY'];
          fs.mkdirSync(output);
          fs.writeFileSync(path.join(output, path.basename(file)), 'untrusted');
        }
      },
    }));
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  }
});
