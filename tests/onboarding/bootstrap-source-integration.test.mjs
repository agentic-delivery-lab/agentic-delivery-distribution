import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { applyBootstrap } from '../../bootstrap/src/bootstrap.mjs';
import { admitBootstrapSources, validateBootstrapSources, VALIDATION_SOURCE_COMMIT } from '../../bootstrap/src/bootstrap-admission.mjs';
import { validateDistribution } from '../../tools/validate-distribution.mjs';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const sourceRoots = {
  controlPlaneRoot: process.env.BOOTSTRAP_CONTROL_PLANE_ROOT ?? path.resolve(root, '../agentic-delivery'),
  validationToolRoot: process.env.BOOTSTRAP_VALIDATION_TOOL_ROOT ?? process.env.BOOTSTRAP_CONTROL_PLANE_ROOT ?? path.resolve(root, '../agentic-delivery'),
  architectureRoot: process.env.BOOTSTRAP_ARCHITECTURE_ROOT ?? path.resolve(root, '../agentic-delivery-architecture'),
  primitivesRoot: process.env.BOOTSTRAP_CUSTOMIZATIONS_ROOT ?? path.resolve(root, '../agentic-delivery-primitives'),
};
async function git(directory, ...args) {
  return (await exec('git', ['--no-replace-objects', '--no-lazy-fetch', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-C', directory, ...args])).stdout.trim();
}

async function fixture(t, { corruptDigest = false, corruptWorkflow = false, corruptResource = false, releasedDistribution = false, unverifiedControlPlane = false } = {}) {
  const callerRoots = { ...sourceRoots };
  const container = path.resolve(root, '../agentic-delivery-distribution.worktrees/owned-fixtures');
  await mkdir(container, { recursive: true });
  const owned = await mkdtemp(path.join(container, 'source-admission-'));
  t.after(() => rm(owned, { recursive: true, force: true }));
  const distributionRoot = path.join(owned, 'distribution');
  const targetRoot = path.join(owned, 'consumer');
  await mkdir(distributionRoot); await mkdir(targetRoot);
  await writeFile(path.join(targetRoot, 'unrelated.txt'), 'Preserve owner bytes.\n');
  for (const relative of ['manifests', '.devcontainer', 'bootstrap/templates', 'packages/agent-plugin']) {
    await mkdir(path.dirname(path.join(distributionRoot, relative)), { recursive: true });
    await cp(path.join(root, relative), path.join(distributionRoot, relative), { recursive: true });
  }
  if (corruptResource) await writeFile(path.join(distributionRoot, 'packages/agent-plugin/skills/architecture-decision/SKILL.md'), 'altered candidate bytes');
  {
    const filename = path.join(distributionRoot, 'manifests/sources.lock.json');
    const lock = JSON.parse(await readFile(filename, 'utf8'));
    lock.sources.find(source => source.id === 'control-plane').verified = !unverifiedControlPlane;
    lock.sources.find(source => source.id === 'distribution-workflow').verified = true;
    await writeFile(filename, JSON.stringify(lock));
  }
  // Synthetic status declarations do not approve real producers. Keep the
  // fixture lifecycle independent of the checked-in release candidate.
  for (const relative of ['manifests/workflow-bundle.json', 'manifests/sources.lock.json',
    'manifests/capabilities.lock.json', 'manifests/automation-projections.lock.json', 'manifests/managed-workspace-source.json', 'packages/agent-plugin/plugin.json']) {
    const filename = path.join(distributionRoot, relative);
    const value = JSON.parse(await readFile(filename, 'utf8'));
    const record = relative.endsWith('plugin.json')
      ? value.extensions['io.github.agentic-delivery-lab']
      : value;
    record.status = releasedDistribution ? 'released' : 'draft';
    await writeFile(filename, JSON.stringify(value));
  }
  if (corruptDigest) {
    const filename = path.join(distributionRoot, 'manifests/capabilities.lock.json');
    const value = JSON.parse(await readFile(filename, 'utf8')); value.contentSha256 = '0'.repeat(64);
    await writeFile(filename, JSON.stringify(value));
  }
  if (corruptWorkflow) {
    const filename = path.join(distributionRoot, 'bootstrap/templates/consumer/.github/workflows/agentic-delivery-quality.yml');
    const bundle = JSON.parse(await readFile(path.join(distributionRoot, 'manifests/workflow-bundle.json'), 'utf8'));
    const bytes = (await readFile(filename, 'utf8')).replace(/(uses: [^\n]+@)[0-9a-f]{40}/, '$1' + '0'.repeat(40));
    await writeFile(filename, bytes + `\n# @${bundle.workflowSource.commit}\n`);
  }
  await git(distributionRoot, 'init', '-b', 'main');
  await git(distributionRoot, 'add', '.');
  await git(distributionRoot, '-c', 'user.name=Synthetic source fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Synthetic Distribution projection data');
  const repositories = {
    'agentic-delivery-lab/agentic-delivery-distribution': [1380894705, distributionRoot],
    'agentic-delivery-lab/agentic-delivery': [1358455028, sourceRoots.controlPlaneRoot],
    'agentic-delivery-lab/agentic-delivery-architecture': [1380894616, sourceRoots.architectureRoot],
    'agentic-delivery-lab/agentic-delivery-agent-customizations': [1380894656, sourceRoots.primitivesRoot],
  };
  const faults = {};
  // Mock only the REST transport. Actual Git integrity, canonical validator,
  // producer tools/digests and immutable snapshot projection run unchanged.
  // This synthetic Distribution commit is not native hosting/adoption proof.
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (faults.mutateCallerRoots) {
      delete faults.mutateCallerRoots;
      callerRoots.controlPlaneRoot = path.join(owned, 'absent-caller-change');
    }
    const parsed = new URL(url); assert.equal(parsed.origin, 'https://api.github.com');
    const parts = parsed.pathname.split('/'); const repository = parts.slice(2, 4).join('/');
    const [id, directory] = repositories[repository];
    if (parts.length === 4) return Response.json({ id: faults.repositoryId ?? id, full_name: repository, default_branch: 'main' });
    if (repository === 'agentic-delivery-lab/agentic-delivery-distribution' && parts[4] === 'releases') {
      assert.equal(parts[5], 'tags');
      if (faults.missingRelease) return new Response('{}', { status: 404 });
      return Response.json({ id: 42, tag_name: parts[6], draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z' });
    }
    if (repository === 'agentic-delivery-lab/agentic-delivery-distribution' && parts[4] === 'git') {
      assert.equal(parts[5], 'ref'); assert.equal(parts[6], 'tags');
      return Response.json({ ref: `refs/tags/${parts[7]}`, object: { type: 'commit', sha: faults.movedReleaseTag ? '0'.repeat(40) : await git(directory, 'rev-parse', 'HEAD') } });
    }
    if (parts[4] === 'commits') return Response.json({ sha: repository.endsWith('agentic-delivery-architecture')
      ? '039196a4c7c097097b5b92fe2e3203dd178c2266' : await git(directory, 'rev-parse', 'HEAD') });
    assert.equal(parts[4], 'compare');
    const [commit, head] = parts[5].split('...');
    await git(directory, 'merge-base', '--is-ancestor', commit, head);
    return Response.json({ status: commit === head ? 'identical' : 'ahead', behind_by: 0,
      base_commit: { sha: commit, commit: { tree: { sha: await git(directory, 'rev-parse', `${commit}^{tree}`) } } },
      merge_base_commit: { sha: commit } });
  });
  return { distributionRoot, targetRoot, sourceRoots: callerRoots, faults, owned };
}

test('candidate graph uses a separate exact accepted validation tool checkout', async (t) => {
  const f = await fixture(t);
  const result = await validateBootstrapSources(f);
  assert.equal(result.graph.status, 'passed');
  assert.equal(result.graph.distribution.skillResources.resources, 17);
  assert.equal(result.proof.sources.at(-1).commit, VALIDATION_SOURCE_COMMIT);
  assert.ok(result.releaseStatuses.includes('draft'));
  await assert.rejects(validateBootstrapSources({ ...f, sourceRoots: { ...f.sourceRoots,
    validationToolRoot: f.sourceRoots.controlPlaneRoot } }), /exact supported immutable input/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('v2 candidate quality check verifies producer-bound bytes without admitting apply', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await validateDistribution(f.distributionRoot, { sourceRoots: f.sourceRoots }),
    { files: 3, sources: 7, automationTemplates: 2 });
  await assert.rejects(applyBootstrap({ ...f, force: true }), /requires released/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('v2 candidate quality check rejects altered projected resources', async (t) => {
  const f = await fixture(t, { corruptResource: true });
  await assert.rejects(validateDistribution(f.distributionRoot, { sourceRoots: f.sourceRoots }), /resource bytes differ/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('controller release metadata checkout cannot differ from its admitted commit', async (t) => {
  const f = await fixture(t);
  const copy = path.join(f.owned, 'controller-record');
  await exec('git', ['clone', '--shared', '--no-hardlinks', f.sourceRoots.controlPlaneRoot, copy]);
  const record = path.join(copy, 'config/controller-release.json');
  await writeFile(record, `${await readFile(record, 'utf8')}\n`);
  await assert.rejects(validateBootstrapSources({ ...f, sourceRoots: { ...f.sourceRoots, controlPlaneRoot: copy } }),
    /exact supported immutable input/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('source validation reuses the exact accepted public tool with real producer digests', async (t) => {
  const f = await fixture(t);
  f.faults.mutateCallerRoots = true;
  const result = await validateBootstrapSources(f);
  assert.equal(result.graph.status, 'passed');
  assert.equal(result.graph.validationScope, 'public-distribution');
  assert.equal(result.proof.sources.at(-1).commit, VALIDATION_SOURCE_COMMIT);
  assert.ok(result.releaseStatuses.includes('draft'));
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('draft source validation cannot approve supported apply, including force and caller flags', async (t) => {
  const f = await fixture(t);
  for (const force of [false, true]) {
    await assert.rejects(applyBootstrap({ ...f, force, admitted: true, verified: true }), /requires released/i);
    assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
    assert.equal(await readFile(path.join(f.targetRoot, 'unrelated.txt'), 'utf8'), 'Preserve owner bytes.\n');
  }
});

test('coherent released fixture passes source admission without writing to a consumer', async (t) => {
  const f = await fixture(t, { releasedDistribution: true });
  const result = await admitBootstrapSources(f);
  assert.equal(result.graph.status, 'passed');
  assert.ok(result.releaseStatuses.every((status) => status === 'released'));
  assert.equal(result.proof.distributionRelease.commit, result.proof.distribution.commit);
  const bundle = JSON.parse(await readFile(path.join(f.distributionRoot, 'manifests/workflow-bundle.json'), 'utf8'));
  assert.equal(result.proof.distributionRelease.tag, `v${bundle.bundleVersion}`);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
  assert.equal(await readFile(path.join(f.targetRoot, 'unrelated.txt'), 'utf8'), 'Preserve owner bytes.\n');
});

test('missing release or moved tag holds supported force apply before consumer writes', async (t) => {
  const f = await fixture(t, { releasedDistribution: true });
  for (const fault of ['missingRelease', 'movedReleaseTag']) {
    f.faults[fault] = true;
    await assert.rejects(applyBootstrap({ ...f, force: true }), /native source|distribution release/i);
    assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
    assert.equal(await readFile(path.join(f.targetRoot, 'unrelated.txt'), 'utf8'), 'Preserve owner bytes.\n');
    delete f.faults[fault];
  }
});

test('wrong observed native ID holds supported force apply without consumer writes', async (t) => {
  const f = await fixture(t); f.faults.repositoryId = 1;
  await assert.rejects(applyBootstrap({ ...f, force: true }), /native source/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('wrong producer digest holds supported force apply without consumer writes', async (t) => {
  const f = await fixture(t, { corruptDigest: true });
  await assert.rejects(applyBootstrap({ ...f, force: true }), /Capabilities Primitive digest/);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});

test('wrong actual workflow pin holds force apply despite a matching comment', async (t) => {
  const f = await fixture(t, { corruptWorkflow: true });
  await assert.rejects(applyBootstrap({ ...f, force: true }), /consumer workflow must separate/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
});


test('released local declarations cannot replace an unverified controller source', async (t) => {
  const f = await fixture(t, { releasedDistribution: true, unverifiedControlPlane: true });
  await assert.rejects(applyBootstrap({ ...f, force: true }), /verified control-plane/i);
  assert.deepEqual(await readdir(f.targetRoot), ['unrelated.txt']);
  assert.equal(await readFile(path.join(f.targetRoot, 'unrelated.txt'), 'utf8'), 'Preserve owner bytes.\n');
});
