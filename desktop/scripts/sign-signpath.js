'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

function signingEnvironment(env = process.env) {
  const required = [
    'SIGNPATH_API_TOKEN', 'SIGNPATH_ORGANIZATION_ID', 'SIGNPATH_PROJECT_SLUG',
    'SIGNPATH_SIGNING_POLICY_SLUG', 'SIGNPATH_ARTIFACT_CONFIGURATION_SLUG',
    'DESKFLOW_SIGNPATH_ACTION',
    'GITHUB_TOKEN', 'GITHUB_RUN_ID', 'GITHUB_REPOSITORY',
    'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RESULTS_URL',
  ];
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
      required.some(name => !env[name])) {
    throw new Error('SignPath signing requires an approved project, artifact policy, and GitHub-hosted workflow. Unsigned releases are not supported.');
  }
  if (!fs.existsSync(env.DESKFLOW_SIGNPATH_ACTION))
    throw new Error('The pinned SignPath action is missing from this workflow.');
  return env;
}

async function uploadArtifact(name, file) {
  const { DefaultArtifactClient } = await import('@actions/artifact');
  return new DefaultArtifactClient().uploadArtifact(name, [file], path.dirname(file), {
    retentionDays: 1,
  });
}

function runAction(action, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [action], {
      env, stdio: 'inherit', windowsHide: true, timeout: 1500000,
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`SignPath signing failed (${signal || code}). No unsigned fallback is permitted.`));
    });
  });
}

async function sign(file, verify, dependencies = {}) {
  const env = signingEnvironment();
  const upload = dependencies.uploadArtifact || uploadArtifact;
  const run = dependencies.runAction || runAction;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'deskflow-signpath-'));
  try {
    const artifact = await upload(`deskflow-signing-input-${randomUUID()}`, file);
    if (!Number.isSafeInteger(artifact.id) || artifact.id <= 0)
      throw new Error('GitHub did not return a signing artifact ID.');
    const output = path.join(directory, 'signed');
    await run(env.DESKFLOW_SIGNPATH_ACTION, {
      ...env,
      'INPUT_CONNECTOR-URL': 'https://pipelineconnector.connectors.signpath.io/GitHubActions/GitHubCom',
      'INPUT_API-TOKEN': env.SIGNPATH_API_TOKEN,
      'INPUT_ORGANIZATION-ID': env.SIGNPATH_ORGANIZATION_ID,
      'INPUT_PROJECT-SLUG': env.SIGNPATH_PROJECT_SLUG,
      'INPUT_SIGNING-POLICY-SLUG': env.SIGNPATH_SIGNING_POLICY_SLUG,
      'INPUT_ARTIFACT-CONFIGURATION-SLUG': env.SIGNPATH_ARTIFACT_CONFIGURATION_SLUG,
      'INPUT_GITHUB-ARTIFACT-ID': String(artifact.id),
      'INPUT_GITHUB-TOKEN': env.GITHUB_TOKEN,
      'INPUT_WAIT-FOR-COMPLETION': 'true',
      'INPUT_WAIT-FOR-COMPLETION-TIMEOUT-IN-SECONDS': '1200',
      'INPUT_SERVICE-UNAVAILABLE-TIMEOUT-IN-SECONDS': '600',
      'INPUT_DOWNLOAD-SIGNED-ARTIFACT-TIMEOUT-IN-SECONDS': '300',
      'INPUT_OUTPUT-ARTIFACT-DIRECTORY': output,
      'INPUT_SKIP-DECOMPRESS': 'false',
    });
    const signed = path.join(output, path.basename(file));
    if (!fs.existsSync(signed))
      throw new Error('SignPath did not return the requested signed binary.');
    verify(signed);
    fs.copyFileSync(signed, file);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

exports.signingEnvironment = signingEnvironment;
exports.sign = sign;
