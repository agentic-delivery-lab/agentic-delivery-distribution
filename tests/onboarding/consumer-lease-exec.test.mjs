// These are subprocess mechanics tests, not source or runtime admission.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, open, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { observeConsumerToolFile } from '../../bootstrap/src/consumer-tool-file.mjs';
import { createLeaseCommandExecutor } from '../../bootstrap/src/consumer-lease-exec.mjs';
import { startIssueBranch } from '../../packages/agent-plugin/scripts/start-issue-branch.mjs';

const run = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'w21-lease-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lease = await open(path.join(root, 'lease'), 'w+', 0o600);
  t.after(() => lease.close());
  execFileSync('/usr/bin/flock', ['--shared', '3'], { stdio: ['ignore', 'ignore', 'ignore', lease.fd] });
  const probe = `#!${process.execPath}\nimport fs from 'node:fs';\nconst s=fs.fstatSync(3,{bigint:true});\nconsole.log(JSON.stringify({dev:String(s.dev),ino:String(s.ino),token:process.env.GH_TOKEN??null, selector:process.env.GIT_DIR??null}));\n`;
  const git = path.join(root, 'git-fixture'); const gh = path.join(root, 'gh-fixture');
  await writeFile(git, probe, { mode: 0o755 }); await writeFile(gh, probe, { mode: 0o755 });
  const gitInfo = await observeConsumerToolFile(git); const ghInfo = await observeConsumerToolFile(gh);
  const leaseStat = await lease.stat({ bigint: true });
  const options = { cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 1_048_576, windowsHide: true };
  const executor = await createLeaseCommandExecutor({ leaseFd: lease.fd, root,
    tools: { git: gitInfo, gh: ghInfo }, environment: { PATH: '/usr/bin:/bin', GH_TOKEN: 'fixture-only', GIT_DIR: '/should-not-pass' } });
  return { root, lease, leaseStat, git, gh, options, executor };
}

test('forwards the actual lease descriptor and keeps Git free of GitHub credentials', async (t) => {
  const f = await fixture(t);
  for (const name of ['git', 'gh']) {
    const result = JSON.parse((await f.executor(name, ['--version'], f.options)).stdout);
    assert.equal(result.dev, String(f.leaseStat.dev)); assert.equal(result.ino, String(f.leaseStat.ino));
    assert.equal(result.selector, null);
    assert.equal(result.token, name === 'gh' ? 'fixture-only' : null);
  }
});

test('rejects tool, root and option overrides before starting a child', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.executor('sh', ['-c', 'true'], f.options));
  await assert.rejects(f.executor('git', ['--version'], { ...f.options, cwd: '/' }));
  await assert.rejects(f.executor('git', ['--version'], { ...f.options, shell: true }));
  await assert.rejects(f.executor('git', ['--version'], { ...f.options, timeout: 60_000 }));
});

test('rejects an executable whose bytes change after observation', async (t) => {
  const f = await fixture(t);
  await writeFile(f.git, '#!/bin/sh\nprintf changed\\n', { mode: 0o755 });
  await assert.rejects(f.executor('git', ['--version'], f.options), /changed/i);
  assert.match(await readFile(f.git, 'utf8'), /changed/);
});

test('times out a child and rejects oversized output without exposing it', async (t) => {
  const f = await fixture(t);
  const slow = path.join(f.root, 'slow'); const loud = path.join(f.root, 'loud');
  await writeFile(slow, `#!${process.execPath}\nsetTimeout(()=>{},10000)\n`, { mode: 0o755 });
  await writeFile(loud, `#!${process.execPath}\nprocess.stdout.write('x'.repeat(10000))\n`, { mode: 0o755 });
  const slowInfo = await observeConsumerToolFile(slow); const loudInfo = await observeConsumerToolFile(loud);
  const executor = await createLeaseCommandExecutor({ leaseFd: f.lease.fd, root: f.root,
    tools: { git: slowInfo, gh: loudInfo }, environment: { PATH: '/usr/bin:/bin' } });
  await assert.rejects(executor('git', [], { ...f.options, timeout: 100 }), /timed out/i);
  await assert.rejects(executor('gh', [], f.options), /prior child shutdown remains uncertain/i);
  const g = await fixture(t);
  const independent = await createLeaseCommandExecutor({ leaseFd: g.lease.fd, root: g.root,
    tools: { git: await observeConsumerToolFile(g.git), gh: loudInfo }, environment: { PATH: '/usr/bin:/bin' } });
  await assert.rejects(independent('gh', [], { ...g.options, maxBuffer: 100 }),
    (error) => /output exceeded bound/i.test(error.message) && !error.message.includes('xxxx'));
  await assert.rejects(independent('git', [], g.options), /prior child shutdown remains uncertain/i);
});

test('does not accept a caller env override for the child', async (t) => {
  const f = await fixture(t);
  const options = { ...f.options, env: { PATH: '/untrusted', GH_TOKEN: 'override', GIT_DIR: '/redirect' } };
  const result = JSON.parse((await f.executor('git', [], options)).stdout);
  assert.equal(result.token, null); assert.equal(result.selector, null);
});

test('holds success when the selected tool changes while a child is running', async (t) => {
  const f = await fixture(t);
  const slow = path.join(f.root, 'changing'); const marker = path.join(f.root, 'started');
  await writeFile(slow, `#!${process.execPath}\nimport fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ready'); setTimeout(()=>console.log('done'),500)\n`, { mode: 0o755 });
  const selected = await observeConsumerToolFile(slow); const other = await observeConsumerToolFile(f.gh);
  const executor = await createLeaseCommandExecutor({ leaseFd: f.lease.fd, root: f.root,
    tools: { git: selected, gh: other }, environment: { PATH: '/usr/bin:/bin' } });
  const pending = executor('git', [], f.options);
  let started = false;
  for (let i = 0; i < 100; i++) {
    try { await lstat(marker); started = true; break; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(started, true);
  await writeFile(slow, '#!/bin/sh\nprintf changed\n');
  await assert.rejects(pending, /tool changed/i);
  await assert.rejects(executor('gh', [], f.options), /prior child shutdown remains uncertain/i);
});

// Actual Git and canonical starter; tool wrappers and GitHub responses are synthetic.
test('canonical starter uses the adapter and forwards the lease to its immediate children', async (t) => {
  const f = await fixture(t);
  const repo = path.join(f.root, 'repo'); await mkdir(repo);
  const git = (...args) => run('/usr/bin/git', ['-C', repo, ...args]);
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'Fixture'); await git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(repo, 'README.md'), 'Disposable.\n'); await git('add', 'README.md'); await git('commit', '-qm', 'initial');
  await git('remote', 'add', 'origin', 'https://github.com/example/consumer.git');
  const head = (await git('rev-parse', 'HEAD')).stdout.trim(); await git('update-ref', 'refs/remotes/origin/main', head);
  const events = path.join(f.root, 'events');
  const expected = `${f.leaseStat.dev}:${f.leaseStat.ino}`;
  const observe = `value=$(/usr/bin/stat -Lc '%d:%i' "/proc/$$/fd/3" 2>/dev/null || :)\n`
    + `if [ "$value" = '${expected}' ]; then echo yes >> '${events}'; else echo no >> '${events}'; fi\n`;
  const gitTool = path.join(f.root, 'git-wrapper'); const ghTool = path.join(f.root, 'gh-wrapper');
  await writeFile(gitTool, `#!/bin/sh\n${observe}exec /usr/bin/git "$@"\n`, { mode: 0o755 });
  await writeFile(ghTool, `#!/bin/sh\n${observe}case "$*" in *issues/1) printf '%s\n' '{"number":1,"html_url":"https://github.com/example/consumer/issues/1","state":"open"}';; *) printf '%s\n' '{"id":1,"full_name":"example/consumer"}';; esac\n`, { mode: 0o755 });
  const executor = await createLeaseCommandExecutor({ leaseFd: f.lease.fd, root: repo,
    tools: { git: await observeConsumerToolFile(gitTool), gh: await observeConsumerToolFile(ghTool) },
    environment: { PATH: '/usr/bin:/bin' } });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('GH_') && !key.startsWith('GITHUB_')));
  const result = await startIssueBranch({ repositoryRoot: repo, repositoryIdentity: { name: 'example/consumer', id: 1 },
    branchType: 'feat', issueNumber: '1', summary: 'lease-adapter', env, execFileImpl: executor });
  assert.equal(result, 'feat/issue-1-lease-adapter');
  const rows = (await readFile(events, 'utf8')).trim().split('\n');
  assert.ok(rows.length >= 15); assert.ok(rows.every((row) => row === 'yes'));
});

test('holds concurrent child requests until the active command settles', async (t) => {
  const f = await fixture(t);
  const slow = path.join(f.root, 'serial');
  await writeFile(slow, `#!${process.execPath}\nsetTimeout(()=>console.log('done'),300)\n`, { mode: 0o755 });
  const executor = await createLeaseCommandExecutor({ leaseFd: f.lease.fd, root: f.root,
    tools: { git: await observeConsumerToolFile(slow), gh: await observeConsumerToolFile(f.gh) },
    environment: { PATH: '/usr/bin:/bin' } });
  const pending = executor('git', [], f.options);
  await assert.rejects(executor('gh', [], f.options), /already running/i);
  assert.match((await pending).stdout, /done/);
  assert.ok((await executor('gh', [], f.options)).stdout);
});

test('stock Git retains the forwarded lease after its Node parent is killed', { timeout: 25_000 }, async (t) => {
  if (process.platform !== 'linux') return t.skip('requires the Linux flock profile');
  const module = new URL('../../bootstrap/src/consumer-lease-exec.mjs', import.meta.url).href;
  const observer = new URL('../../bootstrap/src/consumer-tool-file.mjs', import.meta.url).href;
  const fixturePath = path.resolve(import.meta.dirname, '../fixtures/consumer-lease-survivor.py');
  const result = await run('python3', [fixturePath, process.execPath, module, observer], { timeout: 20_000 });
  assert.match(result.stdout, /lease-retained-after-parent-kill/);
  assert.match(result.stdout, /lease-released-after-descendant-exit/);
});

test('a failed child leaves the executor held without exposing its output', async (t) => {
  const f = await fixture(t);
  const failed = path.join(f.root, 'failed');
  await writeFile(failed, '#!/bin/sh\nprintf fixture-private-output >&2\nexit 1\n', { mode: 0o755 });
  const executor = await createLeaseCommandExecutor({ leaseFd: f.lease.fd, root: f.root,
    tools: { git: await observeConsumerToolFile(failed), gh: await observeConsumerToolFile(f.gh) },
    environment: { PATH: '/usr/bin:/bin' } });
  await assert.rejects(executor('git', [], f.options), (error) => /child failed/i.test(error.message)
    && !error.message.includes('fixture-private-output'));
  await assert.rejects(executor('gh', [], f.options), /prior child shutdown remains uncertain/i);
});

test('Git invocations disable repository hooks and fsmonitor programs', async (t) => {
  const f = await fixture(t); const repo = path.join(f.root, 'git-hooks-repo'); await mkdir(repo);
  const git = (...args) => run('/usr/bin/git', ['-C', repo, ...args]);
  await git('init', '-q', '-b', 'main'); await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(repo, 'README'), 'fixture\n'); await git('add', 'README'); await git('commit', '-qm', 'initial');
  const marker = path.join(f.root, 'unapproved-hook-ran');
  const hook = path.join(f.root, 'fsmonitor');
  await writeFile(hook, `#!/bin/sh\nprintf called > '${marker}'\n`, { mode: 0o755 });
  await git('config', 'core.fsmonitor', hook);
  await writeFile(path.join(repo, '.git/hooks/post-checkout'), `#!/bin/sh\nprintf called > '${marker}'\n`, { mode: 0o755 });
  const executor = await createLeaseCommandExecutor({ leaseFd: f.lease.fd, root: repo,
    tools: { git: await observeConsumerToolFile('/usr/bin/git'), gh: await observeConsumerToolFile(f.gh) },
    environment: { PATH: '/usr/bin:/bin' } });
  const options = { ...f.options, cwd: repo };
  await executor('git', ['status', '--porcelain', '--untracked-files=all'], options);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await executor('git', ['switch', '-c', 'fixture-branch'], options);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
});
