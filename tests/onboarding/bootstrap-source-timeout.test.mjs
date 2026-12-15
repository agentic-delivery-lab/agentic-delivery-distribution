import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verifyNativeGitSource, verifySourceCheckout } from '../../bootstrap/src/bootstrap-native-sources.mjs';

test('native source binding reports timed-out Git observations without exposing command details', { timeout: 45_000 }, async (t) => {
  if (process.platform !== 'linux') return t.skip('requires a POSIX executable fixture');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'w16-git-timeout-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, 'checkout');
  const bin = path.join(scratch, 'bin');
  await mkdir(root); await mkdir(bin);
  const executable = path.join(bin, 'git');
  await writeFile(executable, '#!/bin/sh\nexec /bin/sleep 25\n');
  await chmod(executable, 0o700);
  const savedPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    await assert.rejects(verifyNativeGitSource({ root, repository: 'agentic-delivery-lab/agentic-delivery',
      repositoryId: 1358455028, commit: 'a'.repeat(40) }),
    (error) => /native source binding failed: source command timed out/i.test(error.message)
      && !error.message.includes(scratch) && !error.message.includes('sleep'));
    await assert.rejects(verifySourceCheckout(root, 'a'.repeat(40)),
      (error) => /source checkout verification failed: source command timed out/i.test(error.message)
        && !error.message.includes(scratch) && !error.message.includes('sleep'));
  } finally {
    if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  }
});
