import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { applyBootstrap as applyProjection, rollbackBootstrap } from '../../bootstrap/src/bootstrap-projection.mjs';
import { applyBootstrap } from '../../bootstrap/src/bootstrap.mjs';
import { planManagedWorkspace, PROFILE_PATH, validateWorkspaceSourceManifest, WORKSPACE_SOURCE } from '../../bootstrap/src/managed-workspace-profile.mjs';
import { copySyntheticBundle } from '../fixtures/synthetic-source-lock.mjs';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const launcherPath = '.agentic-delivery/workspace.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('managed workspace requires explicit source admission even for a plan', async () => {
  await assert.rejects(applyBootstrap({ targetRoot: os.tmpdir(), dryRun: true, managedWorkspace: {} }), /source admission/i);
  await assert.rejects(applyBootstrap({ targetRoot: os.tmpdir(), managedWorkspace: {}, force: true, sourceRoots: {} }), /source admission/i);
  await assert.rejects(planManagedWorkspace({ targetRoot: os.tmpdir(), config: {} }), /explicit native repository identity/i);
});

test('launcher and installer agree on the immutable Control Plane source', async () => {
  const launcher = await readFile(path.join(root, 'bootstrap/templates/managed-workspace.mjs'), 'utf8');
  for (const value of Object.values(WORKSPACE_SOURCE).filter(value => typeof value === 'string')) assert.ok(launcher.includes(value));
});

test('workspace source admission requires the exact release, role and file inventory', async () => {
  const read = async name => JSON.parse(await readFile(path.join(root, 'manifests', name), 'utf8'));
  const manifest = await read('managed-workspace-source.json'), bundle = await read('workflow-bundle.json');
  const lock = await read('sources.lock.json'), capabilities = await read('capabilities.lock.json');
  assert.deepEqual(validateWorkspaceSourceManifest(manifest, bundle, lock, capabilities), manifest);
  for (const change of [
    m => { m.controlPlane.commit = '0'.repeat(40); },
    m => { m.controlPlane.files['scripts/start-issue-branch.mjs'] = '0'.repeat(64); },
    m => { delete m.guard.files['validators/workspace-lifecycle/workspace_guard.py']; },
    m => { m.status = 'draft'; }, m => { m.bundleVersion = '999.0.0'; },
  ]) {
    const changed = structuredClone(manifest); change(changed);
    assert.throws(() => validateWorkspaceSourceManifest(changed, bundle, lock, capabilities), /workspace source/i);
  }
  for (const change of [
    l => { l.sources = l.sources.filter(s => s.id !== 'distribution-workspace'); },
    l => { l.sources.push({ ...l.sources.find(s => s.id === 'distribution-workspace') }); },
    l => { l.sources.find(s => s.id === 'distribution-workspace').verified = false; },
  ]) {
    const changed = structuredClone(lock); change(changed);
    assert.throws(() => validateWorkspaceSourceManifest(manifest, bundle, changed, capabilities), /workspace source/i);
  }
});

test('optional workspace files and exact package bytes roll back with bootstrap', async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'adl-workspace-transaction-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const bundle = path.join(scratch, 'bundle'), consumer = path.join(scratch, 'consumer');
  await copySyntheticBundle(root, bundle);
  await mkdir(consumer);
  await exec('git', ['init', '-q', '-b', 'main', consumer]);
  const original = Buffer.from('{ "name": "consumer", "scripts": { "test": "node test.mjs" } }\n');
  await writeFile(path.join(consumer, 'package.json'), original, { mode: 0o640 });
  const packageBytes = Buffer.from('{ "name": "consumer", "scripts": { "test": "node test.mjs", "branch:start": "node .agentic-delivery/workspace.mjs start", "lint:branch": "node .agentic-delivery/workspace.mjs lint" } }\n');
  const files = [
    { path: 'package.json', content: packageBytes, expectedSha256: hash(original), expectedMode: 0o640, mode: 0o640 },
    { path: launcherPath, content: Buffer.from('launcher'), expectedSha256: null, expectedMode: null, mode: 0o644 },
    { path: PROFILE_PATH, content: Buffer.from('private profile'), expectedSha256: null, expectedMode: null, mode: 0o600 },
  ];
  await applyProjection({ distributionRoot: bundle, targetRoot: consumer, managedWorkspace: true, additionalFiles: files });
  assert.deepEqual(await readFile(path.join(consumer, 'package.json')), packageBytes);
  assert.equal((await lstat(path.join(consumer, PROFILE_PATH))).mode & 0o777, 0o600);
  assert.ok((await lstat(path.join(consumer, '.git/.agentic-delivery-bootstrap-transaction.json'))).isFile());
  await assert.rejects(lstat(path.join(consumer, '.agentic-delivery-bootstrap-transaction.json')), { code: 'ENOENT' });
  assert.equal((await exec('git', ['-C', consumer, 'ls-files', '--others', '--ignored', '--exclude-standard'])).stdout, '');
  await rollbackBootstrap({ targetRoot: consumer });
  assert.deepEqual(await readFile(path.join(consumer, 'package.json')), original);
  assert.equal((await lstat(path.join(consumer, 'package.json'))).mode & 0o777, 0o640);
  for (const file of [PROFILE_PATH, launcherPath]) await assert.rejects(lstat(path.join(consumer, file)), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(consumer, '.git/.agentic-delivery-bootstrap-transaction.json')), { code: 'ENOENT' });
});

async function interruptWorkspaceTransaction({ fixture, operation, options, event, env }) {
  const moduleUrl = pathToFileURL(path.join(root, 'bootstrap/src/bootstrap-projection.mjs')).href;
  const child = spawn(process.execPath, ['--import', path.join(root, 'tests/fixtures', fixture), '--input-type=module', '-e',
    `const b = await import(${JSON.stringify(moduleUrl)}); const options = ${JSON.stringify(options)};
      for (const file of options.additionalFiles ?? []) file.content = Buffer.from(file.content.data);
      await b[${JSON.stringify(operation)}](options);`],
  { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let diagnostics = '';
  child.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-4096); });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Interruption boundary timed out.')), 8000);
      function finish(error) {
        clearTimeout(timer); child.off('message', message); child.off('exit', ended); child.off('error', failed);
        if (error) reject(error); else resolve();
      }
      const message = value => { if (value?.event === event) finish(); };
      const ended = () => finish(new Error(`Child ended before boundary: ${diagnostics}`));
      const failed = error => finish(error);
      child.on('message', message); child.once('exit', ended); child.once('error', failed);
    });
    assert.equal(child.kill('SIGKILL'), true);
    assert.equal((await exited).signal, 'SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid !== undefined) await exited;
  }
}

for (const boundary of ['before-link', 'after-link', 'update-append']) {
  test(`private Git journal recovers interruption at ${boundary}`, { timeout: 20_000 }, async (t) => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'adl-private-journal-'));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const bundle = path.join(scratch, 'bundle'), consumer = path.join(scratch, 'consumer');
    await copySyntheticBundle(root, bundle);
    await mkdir(consumer);
    await exec('git', ['init', '-q', '-b', 'main', consumer]);
    const original = Buffer.from('original consumer bytes\n');
    await writeFile(path.join(consumer, 'AGENTS.md'), original);
    const options = { distributionRoot: bundle, targetRoot: consumer, managedWorkspace: true, force: true,
      additionalFiles: [{ path: PROFILE_PATH, content: Buffer.from('private profile'), expectedSha256: null, expectedMode: null, mode: 0o600 }] };
    const journal = path.join(consumer, '.git/.agentic-delivery-bootstrap-transaction.json');
    let priorJournal;
    if (boundary === 'update-append') {
      await applyProjection(options);
      priorJournal = await readFile(journal);
      const manifestFile = path.join(bundle, 'manifests/workflow-bundle.json');
      const manifest = JSON.parse(await readFile(manifestFile));
      manifest.bundleVersion = '0.1.1-test-update';
      await writeFile(manifestFile, JSON.stringify(manifest));
      const agents = manifest.files.find(file => file.target === 'AGENTS.md');
      await writeFile(path.join(bundle, agents.source), 'updated source');
      await interruptWorkspaceTransaction({ fixture: 'bootstrap-pause-during-journal-append.mjs',
        operation: 'applyBootstrap', options: { distributionRoot: bundle, targetRoot: consumer, managedWorkspace: true, update: true },
        event: 'journal-append-partial', env: { BOOTSTRAP_TEST_JOURNAL_TARGET: journal } });
    } else {
      await interruptWorkspaceTransaction({ fixture: 'bootstrap-pause-after-journal-link.mjs',
        operation: 'applyBootstrap', options, event: boundary === 'before-link' ? 'initial-journal-staged' : 'initial-journal-linked',
        env: { BOOTSTRAP_TEST_JOURNAL_TARGET: journal, BOOTSTRAP_TEST_JOURNAL_BEFORE_LINK: boundary === 'before-link' ? '1' : '0',
          TMPDIR: scratch } });
    }
    const indexedAndUntracked = (await exec('git', ['-C', consumer, 'ls-files', '--cached', '--others', '--exclude-standard'])).stdout;
    const ignored = (await exec('git', ['-C', consumer, 'ls-files', '--others', '--ignored', '--exclude-standard'])).stdout;
    assert.ok(!indexedAndUntracked.includes('agentic-delivery-workspace-profile.json'));
    assert.ok(!ignored.includes('agentic-delivery-workspace-profile.json'));
    await assert.rejects(lstat(path.join(consumer, 'agentic-delivery-workspace-profile.json')), { code: 'ENOENT' });
    if (boundary === 'update-append') assert.equal(await readFile(path.join(consumer, 'AGENTS.md'), 'utf8'), 'updated source');
    await assert.rejects(applyProjection(options));
    const { recoverBootstrap } = await import('../../bootstrap/src/bootstrap-projection.mjs');
    await recoverBootstrap({ targetRoot: consumer });
    if (boundary === 'update-append') {
      assert.deepEqual(await readFile(journal), priorJournal);
      assert.deepEqual(await readFile(path.join(consumer, PROFILE_PATH)), Buffer.from('private profile'));
      await rollbackBootstrap({ targetRoot: consumer });
    }
    assert.deepEqual(await readFile(path.join(consumer, 'AGENTS.md')), original);
    await assert.rejects(lstat(journal), { code: 'ENOENT' });
    await assert.rejects(lstat(path.join(consumer, PROFILE_PATH)), { code: 'ENOENT' });
  });
}

// This opt-in test uses real GitHub read access and disposable Git checkouts.
// It never writes to GitHub or changes a production consumer.
test('native managed workspace start, lease use and validation', {
  skip: process.env.ADL_NATIVE_WORKSPACE_TEST !== '1' ? 'requires native source checkouts and GitHub read access' : false,
}, async (t) => {
  const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), 'adl-native-workspace-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const consumer = path.join(scratch, 'consumer');
  const cpRoot = process.env.BOOTSTRAP_CONTROL_PLANE_ROOT ?? path.resolve(root, '../agentic-delivery');
  const primitiveRoot = process.env.BOOTSTRAP_CUSTOMIZATIONS_ROOT ?? path.resolve(root, '../agentic-delivery-agent-customizations');
  const archRoot = process.env.BOOTSTRAP_ARCHITECTURE_ROOT ?? path.resolve(root, '../agentic-delivery-architecture');
  await exec('git', ['clone', '-q', '--no-hardlinks', archRoot, consumer]);
  await exec('git', ['-C', consumer, 'remote', 'set-url', 'origin', 'https://github.com/agentic-delivery-lab/agentic-delivery-architecture.git']);
  const tools = {};
  for (const name of ['node', 'git', 'gh', 'python', 'findmnt']) {
    const executable = name === 'python' ? 'python3' : name;
    const { stdout } = await exec('/bin/sh', ['-c', 'command -v "$1"', 'sh', executable]);
    tools[name] = await realpath(stdout.trim());
  }
  tools.node = await realpath(process.env.ADL_TEST_NODE ?? '/usr/bin/node');
  const files = await planManagedWorkspace({ targetRoot: consumer, controlPlaneRoot: cpRoot,
    primitivesRoot: primitiveRoot, distributionRoot: root,
    config: { repository: 'agentic-delivery-lab/agentic-delivery-architecture', repositoryId: 1380894616, tools } });
  // Install only in this disposable checkout. Ignore the fixture launcher for
  // the clean-primary start check without changing the native default commit.
  for (const file of files) {
    await mkdir(path.dirname(path.join(consumer, file.path)), { recursive: true });
    await writeFile(path.join(consumer, file.path), file.content, { mode: file.mode });
  }
  const repeat = await planManagedWorkspace({ targetRoot: consumer, controlPlaneRoot: cpRoot,
    primitivesRoot: primitiveRoot, distributionRoot: root,
    config: { repository: 'agentic-delivery-lab/agentic-delivery-architecture', repositoryId: 1380894616, tools } });
  assert.deepEqual(repeat.map(file => file.content), files.map(file => file.content));
  const launcherFile = path.join(consumer, launcherPath);
  await writeFile(launcherFile, Buffer.concat([files[1].content, Buffer.from('\n// changed\n')]));
  await assert.rejects(exec(tools.node, [launcherFile, 'lint', 'fix/issue-7-test']), /launcher changed/);
  await writeFile(launcherFile, files[1].content);
  await exec('git', ['-C', consumer, 'restore', '--', 'package.json']);
  // The private Git metadata must not become an ignored worktree artifact.
  await unlink(launcherFile);
  const { stdout: workspace } = await exec('git', ['-C', cpRoot, 'show', `${WORKSPACE_SOURCE.commit}:scripts/managed-workspace.py`]);
  let check;
  try {
    check = await exec(tools.python, ['-I', '-c', workspace, '--root', consumer, '--repository',
      'agentic-delivery-lab/agentic-delivery-architecture', '--repository-id', '1380894616', '--guard-checkout', primitiveRoot, 'check']);
  } catch (error) {
    if (!error.stdout) throw error;
    check = error;
  }
  assert.ok(!JSON.parse(check.stdout).reasons.includes('primary-not-clean-or-synchronized'));
  await writeFile(launcherFile, files[1].content);
  await writeFile(path.join(consumer, '.git/info/exclude'), `\n/${launcherPath}\n`, { flag: 'a' });
  const token = (await exec('gh', ['auth', 'token'])).stdout.trim();
  const emptyGhConfig = path.join(scratch, 'empty-gh-config');
  await mkdir(emptyGhConfig);
  const launch = (...args) => exec(tools.node, [path.join(consumer, launcherPath), ...args], {
    cwd: consumer, env: { ...process.env, AGENTIC_DELIVERY_WORKSPACE_OWNER: 'native_qualification',
      GH_TOKEN: undefined, GITHUB_TOKEN: token, GH_CONFIG_DIR: emptyGhConfig,
      ...(process.env.ADL_NATIVE_SERVICE_MONITORS ? { AGENTIC_DELIVERY_WORKSPACE_SERVICE_MONITORS: process.env.ADL_NATIVE_SERVICE_MONITORS } : {}) }, timeout: 120000,
  });
  await launch('lint', 'fix/issue-7-profile-qualification');
  await assert.rejects(launch('lint', 'invalid'));
  const started = JSON.parse((await launch('start', 'feat', '7', 'current-customizations-lock')).stdout);
  assert.equal(started.status, 'started');
  assert.equal(started.owner, 'native_qualification');
  const use = await launch('run', started.branch, '--', tools.node, '-e', 'process.stdout.write(process.cwd())');
  assert.equal(use.stdout, started.path);
  const resolvedNode = await launch('run', started.branch, '--', 'node', '-p', 'process.execPath');
  assert.equal(await realpath(resolvedNode.stdout.trim()), tools.node);
  const credentials = await launch('run', started.branch, '--', 'node', '-p',
    'JSON.stringify([process.env.GH_TOKEN,process.env.GITHUB_TOKEN,process.env.GH_CONFIG_DIR,Boolean(process.env.AGENTIC_WORKSPACE_LEASE_FD)])');
  assert.deepEqual(JSON.parse(credentials.stdout), [null, null, null, true]);
  await assert.rejects(launch('finish', started.branch, '--pull-request', '0'));
  // Recreate the exact merged PR tip only in this disposable clone.
  const { stdout } = await exec('gh', ['pr', 'view', '27', '-R', 'agentic-delivery-lab/agentic-delivery-architecture',
    '--json', 'state,headRefName,headRefOid']);
  const pr = JSON.parse(stdout);
  assert.equal(pr.state, 'MERGED');
  assert.equal(pr.headRefName, started.branch);
  await exec('git', ['-C', started.path, 'switch', '--detach', pr.headRefOid]);
  await exec('git', ['-C', consumer, 'update-ref', `refs/heads/${started.branch}`, pr.headRefOid, started.base]);
  await exec('git', ['-C', started.path, 'switch', started.branch]);
  try {
    const finished = JSON.parse((await launch('finish', started.branch, '--pull-request', '27')).stdout);
    assert.equal(finished.status, 'removed');
    assert.equal(finished.tip, pr.headRefOid);
    await assert.rejects(lstat(started.path), { code: 'ENOENT' });
  } catch (error) {
    // An uninspectable host must hold disposal unless exact service identities
    // have been explicitly admitted for this disposable qualification.
    if (process.env.ADL_NATIVE_SERVICE_MONITORS || !error.stderr?.includes('Active or uninspectable consumers')) throw error;
    assert.ok((await lstat(started.path)).isDirectory());
  }
});
