// These tests exercise transaction mechanics, not producer/source admission.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { applyBootstrap, rollbackBootstrap } from '../../bootstrap/src/bootstrap-projection.mjs';
import { startIssueBranch } from '../../packages/agent-plugin/scripts/start-issue-branch.mjs';
import { markSyntheticSourcesVerified } from '../fixtures/synthetic-source-lock.mjs';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const journal = '.agentic-delivery-bootstrap-transaction.json';
async function fixture(t, initialIgnore) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'w16-journal-ignore-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const bundle = path.join(scratch, 'bundle'); const consumer = path.join(scratch, 'consumer');
  await mkdir(path.join(bundle, 'bootstrap'), { recursive: true }); await mkdir(consumer);
  await cp(path.join(root, 'bootstrap/templates'), path.join(bundle, 'bootstrap/templates'), { recursive: true });
  await cp(path.join(root, 'manifests'), path.join(bundle, 'manifests'), { recursive: true });
  await markSyntheticSourcesVerified(bundle);
  await run('git', ['init', '-q', '-b', 'main', consumer]);
  if (initialIgnore !== null) await writeFile(path.join(consumer, '.gitignore'), initialIgnore, { mode: 0o640 });
  return { bundle, consumer };
}

test('bootstrap makes its retained recovery journal Git-ignored without replacing consumer rules', async (t) => {
  const original = Buffer.from('# owner rules\r\nbuild/\r\n!build/keep.txt');
  const f = await fixture(t, original);
  const preview = await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer, dryRun: true });
  assert.ok(preview.workfileChanges.some((entry) => entry.target === '.gitignore' && entry.action === 'append'));
  assert.deepEqual(await readFile(path.join(f.consumer, '.gitignore')), original);
  await assert.rejects(lstat(path.join(f.consumer, journal)), { code: 'ENOENT' });
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  const actual = await readFile(path.join(f.consumer, '.gitignore'));
  assert.ok(actual.subarray(0, original.length).equals(original));
  assert.equal((await lstat(path.join(f.consumer, '.gitignore'))).mode & 0o777, 0o640);
  const ignored = await run('git', ['-C', f.consumer, 'check-ignore', '--no-index', journal]);
  assert.equal(ignored.stdout.trim(), journal);
  assert.ok((await lstat(path.join(f.consumer, journal))).isFile());
  await rollbackBootstrap({ targetRoot: f.consumer });
  assert.deepEqual(await readFile(path.join(f.consumer, '.gitignore')), original);
  assert.equal((await lstat(path.join(f.consumer, '.gitignore'))).mode & 0o777, 0o640);
});

test('bootstrap creates a missing ignore file and rollback restores its absence', async (t) => {
  const f = await fixture(t, null);
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  assert.equal((await run('git', ['-C', f.consumer, 'check-ignore', '--no-index', journal])).stdout.trim(), journal);
  await rollbackBootstrap({ targetRoot: f.consumer });
  await assert.rejects(lstat(path.join(f.consumer, '.gitignore')), { code: 'ENOENT' });
});

test('bootstrap creates a missing Git info directory safely', async (t) => {
  const f = await fixture(t, null);
  await rm(path.join(f.consumer, '.git'), { recursive: true });
  await run('git', ['init', '-q', '--template=', f.consumer]);
  await assert.rejects(lstat(path.join(f.consumer, '.git/info')), { code: 'ENOENT' });
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  assert.equal((await run('git', ['-C', f.consumer, 'check-ignore', '--no-index', journal])).stdout.trim(), journal);
  await rollbackBootstrap({ targetRoot: f.consumer });
});

test('bootstrap refuses a symlinked consumer ignore file before writes', async (t) => {
  const f = await fixture(t, null);
  await symlink('elsewhere', path.join(f.consumer, '.gitignore'));
  await assert.rejects(applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer }), /symbolic.link/i);
  await assert.rejects(lstat(path.join(f.consumer, journal)), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(f.consumer, 'AGENTS.md')), { code: 'ENOENT' });
});

test('repeat apply is a no-op and update preserves later consumer rules across rollback', async (t) => {
  const f = await fixture(t, Buffer.from('original/\n'));
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  const installed = await readFile(path.join(f.consumer, '.gitignore'));
  const repeat = await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  assert.equal(repeat.transaction.changed, false);
  assert.deepEqual(await readFile(path.join(f.consumer, '.gitignore')), installed);
  const edited = Buffer.concat([installed, Buffer.from('# consumer later edit\nother/\n')]);
  await writeFile(path.join(f.consumer, '.gitignore'), edited);
  const planned = await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer, update: true, dryRun: true });
  assert.equal(planned.workfileChanges[0].action, 'append');
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer, update: true });
  assert.equal((await run('git', ['-C', f.consumer, 'check-ignore', '--no-index', journal])).stdout.trim(), journal);
  await rollbackBootstrap({ targetRoot: f.consumer });
  assert.deepEqual(await readFile(path.join(f.consumer, '.gitignore')), edited);
  await assert.rejects(rollbackBootstrap({ targetRoot: f.consumer }), /intervening local changes/i);
  assert.deepEqual(await readFile(path.join(f.consumer, '.gitignore')), edited);
});

test('oversized ignore workfile holds before mutation', async (t) => {
  const f = await fixture(t, Buffer.alloc(1024 * 1024 + 1, 0x61));
  await assert.rejects(applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer }), /size bound/i);
  await assert.rejects(lstat(path.join(f.consumer, journal)), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(f.consumer, 'AGENTS.md')), { code: 'ENOENT' });
});

test('update holds if a later ignore rule exposes the existing private journal', async (t) => {
  const f = await fixture(t, null);
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  const ignore = path.join(f.consumer, '.gitignore');
  const edited = Buffer.concat([await readFile(ignore), Buffer.from(`!/${journal}\n`)]);
  await writeFile(ignore, edited);
  const before = await readFile(path.join(f.consumer, journal));
  await assert.rejects(applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer, update: true }), /ignore rules override/);
  assert.deepEqual(await readFile(ignore), edited);
  assert.deepEqual(await readFile(path.join(f.consumer, journal)), before);
});

// The GitHub API responses below are synthetic; Git and the canonical starter are real.
test('committed bootstrap workfiles allow the canonical starter past its clean-main check', async (t) => {
  const f = await fixture(t, Buffer.from('owner-artifacts/\n'));
  const git = (...args) => run('git', ['-C', f.consumer, ...args]);
  await git('config', 'user.name', 'Synthetic fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(f.consumer, 'README.md'), 'Disposable consumer.\n');
  await git('add', 'README.md', '.gitignore'); await git('commit', '-qm', 'Initial consumer');
  await git('remote', 'add', 'origin', 'https://github.com/example/consumer.git');
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  await git('add', 'AGENTS.md', '.github', '.agentic-delivery', '.gitignore');
  await git('commit', '-qm', 'Install synthetic bundle');
  const head = (await git('rev-parse', 'HEAD')).stdout.trim();
  await git('update-ref', 'refs/remotes/origin/main', head);
  assert.equal((await git('status', '--porcelain', '--untracked-files=all')).stdout, '');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('GIT_') && !key.startsWith('GH_') && !key.startsWith('GITHUB_')));
  const execFileImpl = async (executable, args, options) => {
    if (executable !== 'gh') return run(executable, args, options);
    const endpoint = args.at(-1);
    if (endpoint === 'repos/example/consumer') return { stdout: JSON.stringify({ id: 1, full_name: 'example/consumer' }), stderr: '' };
    if (endpoint === 'repos/example/consumer/issues/1') return { stdout: JSON.stringify({ number: 1, html_url: 'https://github.com/example/consumer/issues/1', state: 'open' }), stderr: '' };
    throw new Error('Unexpected fixture endpoint');
  };
  const branch = await startIssueBranch({ repositoryRoot: f.consumer, repositoryIdentity: { name: 'example/consumer', id: 1 },
    branchType: 'feat', issueNumber: '1', summary: 'journal-probe', env, execFileImpl });
  assert.equal(branch, 'feat/issue-1-journal-probe');
  assert.equal((await git('branch', '--show-current')).stdout.trim(), branch);
  assert.ok((await lstat(path.join(f.consumer, journal))).isFile());
});

test('manifest cannot claim the consumer ignore workfile or an overlapping path', async (t) => {
  for (const target of ['.gitignore', '.gitignore/nested']) {
    const f = await fixture(t, null);
    const filename = path.join(f.bundle, 'manifests/workflow-bundle.json');
    const manifest = JSON.parse(await readFile(filename, 'utf8'));
    manifest.files[0].target = target;
    await writeFile(filename, JSON.stringify(manifest));
    await assert.rejects(applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer }), /overlapping or reserved/i);
    await assert.rejects(lstat(path.join(f.consumer, journal)), { code: 'ENOENT' });
  }
});

test('a tracked recovery journal holds before an additional apply', async (t) => {
  const f = await fixture(t, null);
  await applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer });
  const before = await readFile(path.join(f.consumer, journal));
  await run('git', ['-C', f.consumer, 'add', '-f', journal]);
  await assert.rejects(applyBootstrap({ distributionRoot: f.bundle, targetRoot: f.consumer }), /journal.*tracked/i);
  assert.deepEqual(await readFile(path.join(f.consumer, journal)), before);
});
