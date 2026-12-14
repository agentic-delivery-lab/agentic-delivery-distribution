import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { observeConsumerToolFile, observeConsumerToolchain } from '../../bootstrap/src/consumer-tool-file.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'w16-tool-file-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binary = path.join(root, 'tool');
  const bytes = Buffer.from(`#!/bin/sh\ntouch '${path.join(root, 'should-not-run')}'\n`);
  await writeFile(binary, bytes, { mode: 0o755 });
  return { root, binary, bytes };
}

test('observes executable bytes and metadata without running the file', async (t) => {
  const f = await fixture(t);
  const observation = await observeConsumerToolFile(f.binary);
  assert.equal(observation.path, f.binary);
  assert.equal(observation.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(observation.size, f.bytes.length);
  assert.equal(observation.mode, 0o755);
  assert.equal(observation.ownerUid, process.getuid());
  await assert.rejects(lstat(path.join(f.root, 'should-not-run')), { code: 'ENOENT' });
});

test('refuses relative paths, symbolic links and hardlinks', async (t) => {
  const f = await fixture(t);
  const symbolic = path.join(f.root, 'symbolic'); await symlink(f.binary, symbolic);
  await assert.rejects(observeConsumerToolFile('relative'), /absolute/i);
  await assert.rejects(observeConsumerToolFile(symbolic), /canonical|symbolic/i);
  const other = path.join(f.root, 'hardlink'); await link(f.binary, other);
  await assert.rejects(observeConsumerToolFile(f.binary), /supported|link/i);
});

test('refuses group-writable, non-executable and non-file paths', async (t) => {
  const f = await fixture(t);
  await chmod(f.binary, 0o775); await assert.rejects(observeConsumerToolFile(f.binary));
  await chmod(f.binary, 0o644); await assert.rejects(observeConsumerToolFile(f.binary));
  const directory = path.join(f.root, 'directory'); await mkdir(directory);
  await assert.rejects(observeConsumerToolFile(directory));
  assert.deepEqual(await readFile(f.binary), f.bytes);
});

test('refuses empty and oversized files before reading their contents', async (t) => {
  const f = await fixture(t);
  await truncate(f.binary, 0); await assert.rejects(observeConsumerToolFile(f.binary));
  await truncate(f.binary, 128 * 1024 * 1024 + 1); await assert.rejects(observeConsumerToolFile(f.binary));
});

test('refuses a symbolic-link ancestor even when its target is executable', async (t) => {
  const f = await fixture(t);
  const alias = `${f.root}-alias`; await symlink(f.root, alias);
  t.after(() => rm(alias));
  await assert.rejects(observeConsumerToolFile(path.join(alias, 'tool')), /canonical|symbolic/i);
});

test('observes the three explicit tool files as a closed set without executing them', async (t) => {
  const f = await fixture(t);
  const git = path.join(f.root, 'git'); const gh = path.join(f.root, 'gh');
  await writeFile(git, 'fixture git', { mode: 0o755 });
  await writeFile(gh, 'fixture gh', { mode: 0o755 });
  const observed = await observeConsumerToolchain({ node: f.binary, git, gh });
  assert.deepEqual(Object.keys(observed), ['node', 'git', 'gh']);
  assert.equal(observed.node.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(observed.git.path, git); assert.equal(observed.gh.path, gh);
  await assert.rejects(lstat(path.join(f.root, 'should-not-run')), { code: 'ENOENT' });
});

test('rejects missing, additional or duplicate tool identities', async (t) => {
  const f = await fixture(t);
  await assert.rejects(observeConsumerToolchain({ node: f.binary, git: f.binary }));
  await assert.rejects(observeConsumerToolchain({ node: f.binary, git: f.binary, gh: f.binary }));
  await assert.rejects(observeConsumerToolchain({ node: f.binary, git: f.binary, gh: f.binary, extra: f.binary }));
  await assert.rejects(observeConsumerToolchain([f.binary, f.binary, f.binary]));
});
