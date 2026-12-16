// Projection/transaction tests use the mechanics layer, not source admission.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { appendFile, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as bootstrap from '../../bootstrap/src/bootstrap-projection.mjs';
import { markSyntheticSourcesVerified } from '../fixtures/synthetic-source-lock.mjs';

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
let distributionRoot;
before(async () => {
  distributionRoot = await mkdtemp(path.join(os.tmpdir(), 'distribution-recovery-source-'));
  await mkdir(path.join(distributionRoot, 'bootstrap'));
  await cp(path.join(repositoryRoot, 'bootstrap/templates'), path.join(distributionRoot, 'bootstrap/templates'), { recursive: true });
  await cp(path.join(repositoryRoot, 'manifests'), path.join(distributionRoot, 'manifests'), { recursive: true });
  await markSyntheticSourcesVerified(distributionRoot);
});
after(async () => { if (distributionRoot) await rm(distributionRoot, { recursive: true, force: true }); });
const lockRelative = '.agentic-delivery/distribution.lock.json';
const journalRelative = '.agentic-delivery-bootstrap-transaction.json';
const originalAgents = Buffer.from([35, 32, 79, 119, 110, 101, 114, 10, 0, 255, 10]);
const unrelatedBytes = Buffer.from('Unrelated consumer-owned file; preserve exactly.\n');

async function fixture(t, { priorLock = false } = {}) {
  const owned = await mkdtemp(path.join(os.tmpdir(), 'distribution-recovery-'));
  const targetRoot = path.join(owned, 'consumer');
  // Registered before initialization; also restores fixture-only denial permissions.
  t.after(async () => {
    await chmod(path.join(targetRoot, '.github/workflows'), 0o755).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rm(owned, { recursive: true, force: true });
  });
  await mkdir(targetRoot);
  await writeFile(path.join(targetRoot, 'AGENTS.md'), originalAgents);
  await chmod(path.join(targetRoot, 'AGENTS.md'), 0o640);
  await writeFile(path.join(targetRoot, 'unrelated.txt'), unrelatedBytes);
  const manifest = await bootstrap.validateBootstrapManifest(distributionRoot);
  let previousLock = null;
  if (priorLock) {
    const preview = await bootstrap.applyBootstrap({ distributionRoot, targetRoot, force: true, dryRun: true });
    previousLock = Buffer.from(`${JSON.stringify({ ...preview.lock, bundleVersion: '0.0.1' }, null, 4)}\n\n`);
    await mkdir(path.join(targetRoot, '.agentic-delivery'), { recursive: true });
    await writeFile(path.join(targetRoot, lockRelative), previousLock);
    await chmod(path.join(targetRoot, lockRelative), 0o600);
  }
  return { targetRoot, manifest, previousLock };
}

async function assertAbsent(filename) {
  await assert.rejects(lstat(filename), { code: 'ENOENT' });
}

async function assertOriginal({ targetRoot, manifest, previousLock }) {
  assert.deepEqual(await readFile(path.join(targetRoot, 'AGENTS.md')), originalAgents);
  assert.equal((await lstat(path.join(targetRoot, 'AGENTS.md'))).mode & 0o777, 0o640);
  assert.deepEqual(await readFile(path.join(targetRoot, 'unrelated.txt')), unrelatedBytes);
  for (const entry of manifest.files) {
    if (entry.target !== 'AGENTS.md') await assertAbsent(path.join(targetRoot, entry.target));
  }
  if (previousLock === null) await assertAbsent(path.join(targetRoot, lockRelative));
  else {
    assert.deepEqual(await readFile(path.join(targetRoot, lockRelative)), previousLock);
    assert.equal((await lstat(path.join(targetRoot, lockRelative))).mode & 0o777, 0o600);
  }
}

// Include recovery state and file modes: a rejected operation must make no writes.
async function snapshot(directory) {
  const result = {};
  async function visit(current, relative = '') {
    for (const name of (await readdir(current)).sort()) {
      const filename = path.join(current, name);
      const key = relative ? `${relative}/${name}` : name;
      const info = await lstat(filename);
      assert.ok(info.isDirectory() || info.isFile(), 'Fixture tree contains only directories and regular files');
      result[key] = { directory: info.isDirectory(), mode: info.mode & 0o777 };
      if (info.isDirectory()) await visit(filename, key);
      else result[key].bytes = (await readFile(filename)).toString('base64');
    }
  }
  await visit(directory);
  return result;
}

function requiredApi(name) {
  assert.equal(typeof bootstrap[name], 'function', `bootstrap must export ${name}({ targetRoot })`);
  return bootstrap[name];
}

test('unsupported filesystem type rejects bootstrap before changing consumer state', async (t) => {
  const state = await fixture(t);
  const before = await snapshot(state.targetRoot);
  const moduleUrl = pathToFileURL(path.join(repositoryRoot, 'bootstrap/src/bootstrap-projection.mjs')).href;
  await assert.rejects(promisify(execFile)(process.execPath, [
    '--import', path.join(repositoryRoot, 'tests/fixtures/bootstrap-unsupported-filesystem.mjs'), '--input-type=module', '-e',
    `const b = await import(${JSON.stringify(moduleUrl)}); await b.applyBootstrap(${JSON.stringify({ distributionRoot, targetRoot: state.targetRoot, force: true })});`,
  ], { env: { ...process.env, BOOTSTRAP_TEST_FS_TARGET: state.targetRoot } }), /unsupported.*filesystem|filesystem.*profile/i);
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('forced bootstrap rollback restores exact prior bytes, modes, lock and absent managed files', async (t) => {
  const state = await fixture(t, { priorLock: true });
  const before = await snapshot(state.targetRoot);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  assert.notDeepEqual(await readFile(path.join(state.targetRoot, 'AGENTS.md')), originalAgents);
  await requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot });
  await assertOriginal(state);
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('idempotent second apply retains the first installation rollback baseline', async (t) => {
  const state = await fixture(t, { priorLock: true });
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  const installed = await readFile(path.join(state.targetRoot, lockRelative));
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot });
  assert.deepEqual(await readFile(path.join(state.targetRoot, lockRelative)), installed);
  await requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot });
  await assertOriginal(state);
});

test('rolling back a changed later installation restores the preceding live rollback journal', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  const installedA = await snapshot(state.targetRoot);
  const sourceB = path.join(path.dirname(state.targetRoot), 'synthetic-release-B');
  await cp(path.join(distributionRoot, 'bootstrap/templates'), path.join(sourceB, 'bootstrap/templates'), { recursive: true });
  await cp(path.join(distributionRoot, 'manifests'), path.join(sourceB, 'manifests'), { recursive: true });
  const manifestPath = path.join(sourceB, 'manifests/workflow-bundle.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.bundleVersion = '0.1.0-synthetic-B';
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(path.join(sourceB, 'bootstrap/templates/consumer/AGENTS.md'), 'Synthetic second release.\n');
  await bootstrap.applyBootstrap({ distributionRoot: sourceB, targetRoot: state.targetRoot, force: true });
  await requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot });
  assert.deepEqual(await snapshot(state.targetRoot), installedA);
  await requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot });
  await assertOriginal(state);
});

test('later filesystem permission failure automatically restores earlier managed changes', {
  skip: process.platform === 'win32' || process.getuid?.() === 0
    ? 'A real POSIX EACCES fixture requires a non-root account' : false,
}, async (t) => {
  const state = await fixture(t);
  const workflows = path.join(state.targetRoot, '.github/workflows');
  await mkdir(workflows, { recursive: true });
  await chmod(workflows, 0o555);
  // Confirm that this host actually enforces the intended failure boundary.
  await assert.rejects(writeFile(path.join(workflows, 'permission-probe'), 'fixture'), { code: 'EACCES' });
  await assert.rejects(bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true }));
  await assertOriginal(state);
});

test('rollback rejects an intervening local edit before changing any file', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  // Edit a later entry, so a rollback must preflight all entries before restoring AGENTS.
  const later = state.manifest.files.at(-1).target;
  await writeFile(path.join(state.targetRoot, later), 'User edit after bootstrap; do not overwrite.\n');
  const before = await snapshot(state.targetRoot);
  await assert.rejects(requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot }));
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('rollback rejects a later permission change before restoring any earlier file', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await chmod(path.join(state.targetRoot, state.manifest.files.at(-1).target), 0o600);
  const before = await snapshot(state.targetRoot);
  await assert.rejects(requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot }), /local changes/);
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('rollback preserves unrelated new files inside bootstrap-created directories', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  const unrelated = path.join(state.targetRoot, '.github/workflows/user-owned.yml');
  await writeFile(unrelated, unrelatedBytes);
  await requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot });
  await assertOriginal(state);
  assert.deepEqual(await readFile(unrelated), unrelatedBytes);
});

test('rollback holds when created parent directories have been replaced', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  const originalDirectory = path.join(path.dirname(state.targetRoot), 'retained-original-github');
  await rename(path.join(state.targetRoot, '.github'), originalDirectory);
  await cp(originalDirectory, path.join(state.targetRoot, '.github'), { recursive: true });
  const before = await snapshot(state.targetRoot);
  await assert.rejects(requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot }), /directory|ownership|identity/);
  assert.deepEqual(await snapshot(state.targetRoot), before);
  assert.ok((await lstat(originalDirectory)).isDirectory());
});

test('recovery refuses to undo a successfully committed installation', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  assert.equal((await lstat(path.join(state.targetRoot, journalRelative))).mode & 0o077, 0);
  const before = await snapshot(state.targetRoot);
  await assert.rejects(requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot }), /committed|rollback/);
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('corrupt recovery journal holds normal apply and explicit recovery without writes', async (t) => {
  const state = await fixture(t);
  await mkdir(path.join(state.targetRoot, '.agentic-delivery'), { recursive: true });
  await writeFile(path.join(state.targetRoot, journalRelative), '{invalid interrupted journal\n');
  await chmod(path.join(state.targetRoot, journalRelative), 0o600);
  const before = await snapshot(state.targetRoot);
  await assert.rejects(bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true }));
  assert.deepEqual(await snapshot(state.targetRoot), before);
  await assert.rejects(requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot }));
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('a corrupt complete appended record holds rollback without changing consumer state', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await appendFile(path.join(state.targetRoot, journalRelative), '{"invalid":"complete record"}\n');
  const before = await snapshot(state.targetRoot);
  await assert.rejects(requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot }), /journal/);
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

for (const { operation, pause } of [
  { operation: 'applyBootstrap', pause: 'rename' },
  { operation: 'applyBootstrap', pause: 'temp-flush' },
  { operation: 'applyBootstrap', pause: 'partial-write' },
  { operation: 'applyBootstrap', pause: 'journal-append' },
  { operation: 'rollbackBootstrap', pause: 'rename' },
  { operation: 'rollbackBootstrap', pause: 'temp-flush' },
  { operation: 'rollbackBootstrap', pause: 'partial-write' },
  { operation: 'rollbackBootstrap', pause: 'directory-removal' },
  { operation: 'rollbackBootstrap', pause: 'journal-removal' },
]) {
test(`SIGKILL during ${operation} at ${pause} preserves recoverable or completed prior state`, {
  skip: process.platform === 'win32' ? 'This fixture requires POSIX SIGKILL semantics' : false,
  timeout: 20_000,
}, async (t) => {
  const state = await fixture(t, { priorLock: true });
  const priorState = await snapshot(state.targetRoot);
  if (operation === 'rollbackBootstrap') await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  const moduleUrl = pathToFileURL(path.join(repositoryRoot, 'bootstrap/src/bootstrap-projection.mjs')).href;
  const fixtureName = ['temp-flush', 'partial-write'].includes(pause) ? 'temp-flush' : pause === 'rename' ? 'rename' : 'removal';
  const preload = path.join(repositoryRoot, pause === 'journal-append' ? 'tests/fixtures/bootstrap-pause-during-journal-append.mjs' : `tests/fixtures/bootstrap-pause-after-${fixtureName}.mjs`);
  const args = operation === 'applyBootstrap' ? { distributionRoot, targetRoot: state.targetRoot, force: true } : { targetRoot: state.targetRoot };
  const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e',
    `const bootstrap = await import(${JSON.stringify(moduleUrl)}); await bootstrap[${JSON.stringify(operation)}](${JSON.stringify(args)});`], {
    env: { ...process.env, BOOTSTRAP_TEST_RENAME_TARGET: path.join(state.targetRoot, 'AGENTS.md'),
      BOOTSTRAP_TEST_REMOVE_TARGET: path.join(state.targetRoot, pause === 'directory-removal' ? '.github/workflows' : journalRelative),
      BOOTSTRAP_TEST_TEMP_PHASE: pause,
      BOOTSTRAP_TEST_JOURNAL_TARGET: path.join(state.targetRoot, journalRelative),
      BOOTSTRAP_TEST_REMOVE_KIND: pause === 'directory-removal' ? 'directory' : 'journal' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let diagnostics = '';
  child.stderr.on('data', (data) => { diagnostics = (diagnostics + data).slice(-8_192); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No managed rename was observed: ${diagnostics}`)), 8_000);
      const finish = (error) => {
        clearTimeout(timer);
        child.off('message', message);
        child.off('error', failed);
        child.off('exit', ended);
        if (error) reject(error); else resolve();
      };
      const message = (value) => {
        if (value?.event === ({ rename: 'managed-file-renamed', 'temp-flush': 'managed-temp-flushed', 'partial-write': 'managed-temp-partial', 'journal-append': 'journal-append-partial', 'directory-removal': 'directory-removed', 'journal-removal': 'journal-removed' })[pause]) finish();
      };
      const failed = (error) => finish(error);
      const ended = () => finish(new Error(`Child exited before the interruption boundary: ${diagnostics}`));
      child.on('message', message);
      child.once('error', failed);
      child.once('exit', ended);
    });
    const beforeRename = ['temp-flush', 'partial-write'].includes(pause);
    const expectOriginal = operation === 'applyBootstrap' ? beforeRename : !beforeRename;
    if (expectOriginal) assert.deepEqual(await readFile(path.join(state.targetRoot, 'AGENTS.md')), originalAgents);
    else assert.notDeepEqual(await readFile(path.join(state.targetRoot, 'AGENTS.md')), originalAgents);
    assert.equal(child.kill('SIGKILL'), true);
    assert.equal((await exited).signal, 'SIGKILL');
    if (pause === 'journal-removal') {
      await assertOriginal(state);
      await requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot });
      assert.deepEqual(await snapshot(state.targetRoot), priorState);
      return;
    }
    // Durability must precede the managed rename, not follow successful apply.
    assert.ok((await readFile(path.join(state.targetRoot, journalRelative))).length > 0);
    const interrupted = await snapshot(state.targetRoot);
    await assert.rejects(bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true }));
    assert.deepEqual(await snapshot(state.targetRoot), interrupted);
    await requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot });
    await assertOriginal(state);
    assert.deepEqual(await snapshot(state.targetRoot), priorState);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (child.pid !== undefined) await exited;
  }
});
}

for (const beforeLink of [true, false]) test(`interruption ${beforeLink ? 'before' : 'after'} initial journal publication keeps staging outside Git`, {
  skip: process.platform === 'win32' ? 'This fixture requires POSIX SIGKILL semantics' : false,
  timeout: 20_000,
}, async (t) => {
  const state = await fixture(t);
  await promisify(execFile)('git', ['init', '--quiet', state.targetRoot]);
  const withoutGit = (tree) => Object.fromEntries(Object.entries(tree).filter(([name]) => name !== '.git' && !name.startsWith('.git/')));
  const original = withoutGit(await snapshot(state.targetRoot));
  const moduleUrl = pathToFileURL(path.join(repositoryRoot, 'bootstrap/src/bootstrap-projection.mjs')).href;
  const preload = path.join(repositoryRoot, 'tests/fixtures/bootstrap-pause-after-journal-link.mjs');
  const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e',
    `const b = await import(${JSON.stringify(moduleUrl)}); await b.applyBootstrap(${JSON.stringify({ distributionRoot, targetRoot: state.targetRoot, force: true })});`], {
    env: { ...process.env, BOOTSTRAP_TEST_JOURNAL_TARGET: path.join(state.targetRoot, journalRelative),
      BOOTSTRAP_TEST_JOURNAL_BEFORE_LINK: beforeLink ? '1' : '0', TMPDIR: path.dirname(state.targetRoot) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const source = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Initial journal link was not observed')), 8_000);
      child.once('message', (message) => {
        clearTimeout(timer);
        message?.event === (beforeLink ? 'initial-journal-staged' : 'initial-journal-linked')
          ? resolve(message.source) : reject(new Error('Unexpected event'));
      });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Child exited before initial journal publication')); });
    });
    const directory = path.dirname(source);
    assert.equal(path.dirname(directory), await import('node:fs/promises').then((fs) => fs.realpath('/tmp')));
    assert.ok(path.basename(directory).startsWith('agentic-bootstrap-journal-'));
    assert.equal((await lstat(directory)).mode & 0o077, 0);
    const { stdout } = await promisify(execFile)('git', ['-C', state.targetRoot, 'ls-files', '--others', '--exclude-standard']);
    assert.ok(!stdout.includes('agentic-bootstrap-journal-'));
    assert.ok(!stdout.includes(journalRelative));
    await promisify(execFile)('git', ['-C', state.targetRoot, 'check-ignore', '--no-index', '--quiet', '--', journalRelative]);
    assert.ok(!source.startsWith(`${state.targetRoot}/`));
    child.kill('SIGKILL');
    assert.equal((await exited).signal, 'SIGKILL');
    await requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot });
    await assertAbsent(directory);
    assert.deepEqual(withoutGit(await snapshot(state.targetRoot)), original);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});

test('unpublished staging is preserved and blocks a new transaction', async (t) => {
  const state = await fixture(t);
  const staging = path.join(state.targetRoot, `${journalRelative}.initial-12345678-1234-4234-8234-123456789012`);
  await writeFile(staging, 'Unverified partial data', { mode: 0o600 });
  const before = await snapshot(state.targetRoot);
  await assert.rejects(bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true }), /Unpublished bootstrap journal staging/);
  await assert.rejects(requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot }), /Unpublished bootstrap journal staging/);
  assert.deepEqual(await snapshot(state.targetRoot), before);
});

test('consumer ignore rules cannot expose a private journal', async (t) => {
  const state = await fixture(t);
  const git = (...args) => promisify(execFile)('git', ['-C', state.targetRoot, ...args]);
  await git('init', '--quiet');
  const exclude = path.join(state.targetRoot, '.git/info/exclude');
  const prior = Buffer.from('# Existing local rules\n/local-only');
  await writeFile(exclude, prior);
  await writeFile(path.join(state.targetRoot, '.gitignore'), `!/${journalRelative}\n`);
  await assert.rejects(bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true }), /ignore rules override/);
  await assertAbsent(path.join(state.targetRoot, journalRelative));
  assert.ok((await readFile(exclude)).subarray(0, prior.length).equals(prior));
  assert.deepEqual(await readFile(path.join(state.targetRoot, 'AGENTS.md')), originalAgents);
});

test('a later Git checkout protects an existing recovery journal on apply', async (t) => {
  const state = await fixture(t);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await promisify(execFile)('git', ['init', '--quiet', state.targetRoot]);
  await rm(path.join(state.targetRoot, '.gitignore'));
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await promisify(execFile)('git', ['-C', state.targetRoot, 'check-ignore', '--no-index', '--quiet', '--', journalRelative]);
  const exclude = await readFile(path.join(state.targetRoot, '.git/info/exclude'), 'utf8');
  assert.ok(exclude.includes(`/${journalRelative}`));
});

for (const ignoreCase of [false, true]) test(`rollback holds when restored ignore rules expose the journal (ignoreCase=${ignoreCase})`, async (t) => {
  const state = await fixture(t);
  const ignore = path.join(state.targetRoot, '.gitignore');
  await writeFile(ignore, `!/${ignoreCase ? journalRelative.toUpperCase() : journalRelative}\n`);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await promisify(execFile)('git', ['init', '--quiet', state.targetRoot]);
  if (ignoreCase) await promisify(execFile)('git', ['-C', state.targetRoot, 'config', 'core.ignoreCase', 'true']);
  const before = await snapshot(state.targetRoot);
  await assert.rejects(requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot }), /Restored consumer ignore rules/);
  const after = await snapshot(state.targetRoot);
  const withoutGit = (tree) => Object.fromEntries(Object.entries(tree).filter(([name]) => name !== '.git' && !name.startsWith('.git/')));
  assert.deepEqual(withoutGit(after), withoutGit(before));
});

test('interrupted rollback protects the journal after restoring the prior ignore file', {
  skip: process.platform === 'win32' ? 'This fixture requires POSIX SIGKILL semantics' : false,
  timeout: 20_000,
}, async (t) => {
  const state = await fixture(t);
  const ignore = path.join(state.targetRoot, '.gitignore');
  const original = Buffer.from('/local-only\n');
  await writeFile(ignore, original);
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await promisify(execFile)('git', ['init', '--quiet', state.targetRoot]);
  const moduleUrl = pathToFileURL(path.join(repositoryRoot, 'bootstrap/src/bootstrap-projection.mjs')).href;
  const preload = path.join(repositoryRoot, 'tests/fixtures/bootstrap-pause-after-rename.mjs');
  const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e',
    `const b = await import(${JSON.stringify(moduleUrl)}); await b.rollbackBootstrap(${JSON.stringify({ targetRoot: state.targetRoot })});`], {
    env: { ...process.env, BOOTSTRAP_TEST_RENAME_TARGET: ignore }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Ignore restoration was not observed')), 8_000);
      child.once('message', (message) => { clearTimeout(timer); message?.event === 'managed-file-renamed' ? resolve() : reject(new Error('Unexpected event')); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Child exited before ignore restoration')); });
    });
    child.kill('SIGKILL');
    assert.equal((await exited).signal, 'SIGKILL');
    assert.deepEqual(await readFile(ignore), original);
    await promisify(execFile)('git', ['-C', state.targetRoot, 'check-ignore', '--no-index', '--quiet', '--', journalRelative]);
    await requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot });
    assert.deepEqual(await readFile(ignore), original);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});

test('interrupted ignore verification leaves no staging inside the consumer', {
  skip: process.platform === 'win32' ? 'This fixture requires POSIX SIGKILL semantics' : false,
  timeout: 20_000,
}, async (t) => {
  const state = await fixture(t);
  const ignore = path.join(state.targetRoot, '.gitignore');
  await writeFile(ignore, '!/unrelated-file\n');
  await bootstrap.applyBootstrap({ distributionRoot, targetRoot: state.targetRoot, force: true });
  await promisify(execFile)('git', ['init', '--quiet', state.targetRoot]);
  const moduleUrl = pathToFileURL(path.join(repositoryRoot, 'bootstrap/src/bootstrap-projection.mjs')).href;
  const preload = path.join(repositoryRoot, 'tests/fixtures/bootstrap-pause-after-journal-link.mjs');
  const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-e',
    `const b = await import(${JSON.stringify(moduleUrl)}); await b.rollbackBootstrap(${JSON.stringify({ targetRoot: state.targetRoot })});`], {
    env: { ...process.env, TMPDIR: state.targetRoot, BOOTSTRAP_TEST_PAUSE_IGNORE_CHECK: '1',
      BOOTSTRAP_TEST_JOURNAL_TARGET: path.join(state.targetRoot, journalRelative) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const source = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Ignore check was not observed')), 8_000);
      child.once('message', (message) => { clearTimeout(timer); message?.event === 'ignore-check-written' ? resolve(message.source) : reject(new Error('Unexpected event')); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Child exited before ignore check')); });
    });
    const directory = path.dirname(path.dirname(source));
    assert.ok(!source.startsWith(`${state.targetRoot}/`));
    child.kill('SIGKILL');
    assert.equal((await exited).signal, 'SIGKILL');
    await assert.rejects(requiredApi('recoverBootstrap')({ targetRoot: state.targetRoot }), /committed/);
    await assertAbsent(directory);
    await requiredApi('rollbackBootstrap')({ targetRoot: state.targetRoot });
    assert.equal(await readFile(ignore, 'utf8'), '!/unrelated-file\n');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
});
