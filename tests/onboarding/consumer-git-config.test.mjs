// Configuration observations are not tool, source or runtime admission.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { checkConsumerGitConfigObservation } from '../../bootstrap/src/consumer-git-config.mjs';

const exec = promisify(execFile);
async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'w21-config-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = async (...args) => (await exec('/usr/bin/git', ['-C', root, ...args], { env, encoding: 'buffer' })).stdout;
  await git('init', '-q', '-b', 'main'); await git('config', 'user.name', 'Fixture'); await git('config', 'user.email', 'fixture@example.invalid');
  await git('remote', 'add', 'origin', 'https://github.com/example/consumer.git');
  const options = { root, commonGitDir: path.join(root, '.git'), worktreeGitDir: path.join(root, '.git'), repository: 'example/consumer' };
  const observe = () => git('config', '--null', '--list', '--show-scope', '--show-origin');
  return { root, git, options, observe };
}

test('accepts bounded stock repository and branch-tracking configuration as an observation', async (t) => {
  const f = await fixture(t);
  await f.git('config', 'branch.main.remote', 'origin'); await f.git('config', 'branch.main.merge', 'refs/heads/main');
  const result = checkConsumerGitConfigObservation(await f.observe(), f.options);
  assert.ok(result.keysChecked >= 8);
});

for (const [label, key, value] of [
  ['clean filter', 'filter.probe.clean', '/bin/sh'],
  ['filesystem monitor', 'core.fsmonitor', '/bin/sh'],
  ['custom hooks', 'core.hooksPath', '/tmp/hooks'],
  ['external include', 'include.path', '/tmp/nonexistent'],
  ['URL rewrite', 'url.https://elsewhere/.insteadof', 'https://github.com/'],
]) {
  test(`holds on ${label} without echoing its value`, async (t) => {
    const f = await fixture(t); await f.git('config', key, value);
    const bytes = await f.observe();
    assert.throws(() => checkConsumerGitConfigObservation(bytes, f.options), /unsupported/i);
  });
}

test('holds on duplicate, foreign-origin, malformed and credential-bearing records', async (t) => {
  const f = await fixture(t); const safe = await f.observe();
  const check = (bytes) => checkConsumerGitConfigObservation(bytes, f.options);
  assert.throws(() => check(Buffer.concat([safe, Buffer.from('local\0file:.git/config\0core.bare\nfalse\0')])));
  assert.throws(() => check(Buffer.concat([safe, Buffer.from('local\0file:/tmp/elsewhere\0user.name\nfixture\0')])));
  assert.throws(() => check(Buffer.from('local\0file:.git/config\0broken')));
  await f.git('remote', 'set-url', 'origin', 'https://secret@example.com/example/consumer.git');
  const changed = await f.observe();
  assert.throws(() => check(changed));
});

test('supports organization-default repository names while rejecting dot-path aliases', async (t) => {
  const f = await fixture(t);
  for (const name of ['.github', '.github-private']) {
    await f.git('remote', 'set-url', 'origin', `https://github.com/agentic-delivery-lab/${name}.git`);
    const bytes = await f.observe();
    assert.ok(checkConsumerGitConfigObservation(bytes, { ...f.options, repository: `agentic-delivery-lab/${name}` }).keysChecked);
  }
  const bytes = await f.observe();
  for (const name of ['.', '..']) assert.throws(() => checkConsumerGitConfigObservation(bytes, { ...f.options, repository: `agentic-delivery-lab/${name}` }));
});
