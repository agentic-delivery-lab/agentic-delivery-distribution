// Projection/transaction tests use the mechanics layer, not source admission.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { applyBootstrap, bootstrapPlan, validateBootstrapManifest } from '../../bootstrap/src/bootstrap-projection.mjs';
import { promoteAgentProjections, promotionPlan } from '../../bootstrap/src/promote-agent-projections.mjs';
import { validateDistribution } from '../../tools/validate-distribution.mjs';
import { copySyntheticBundle } from '../fixtures/synthetic-source-lock.mjs';

const root = path.resolve(import.meta.dirname, '../..');
let mechanicsRoot;
before(async () => {
  mechanicsRoot = await mkdtemp(path.join(os.tmpdir(), 'distribution-mechanics-source-'));
  await copySyntheticBundle(root, mechanicsRoot);
});
after(async () => { if (mechanicsRoot) await rm(mechanicsRoot, { recursive: true, force: true }); });

test('distribution bundle is thin, pinned, and selects the current release candidate', async () => {
  await assert.rejects(validateDistribution(root), /source admission requires explicit/);
  const manifest = JSON.parse(await readFile(path.join(root, 'manifests/workflow-bundle.json'), 'utf8'));
  assert.equal(manifest.bundleVersion, '0.2.0');
  assert.equal(manifest.status, 'released');
});

test('Codex repository marketplace exposes the portable Agent Plugin package', async () => {
  const marketplace = JSON.parse(await readFile(path.join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  const pluginManifest = JSON.parse(await readFile(path.join(root, 'packages/agent-plugin/plugin.json'), 'utf8'));
  assert.equal(marketplace.name, 'agentic-delivery-distribution');
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, pluginManifest.name);
  assert.equal(marketplace.plugins[0].source.source, 'local');
  assert.equal(marketplace.plugins[0].source.path, './packages/agent-plugin');
  assert.equal(marketplace.plugins[0].policy.installation, 'AVAILABLE');
  assert.equal(marketplace.plugins[0].policy.authentication, 'ON_INSTALL');
  assert.equal(marketplace.plugins[0].interface.displayName, 'Agentic Delivery');
});

test('a verified source lock alone cannot approve an unverified v2 projection', async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-distribution-verified-source-lock-'));
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  // Copy only validator data, never a source checkout, .git or dependencies.
  for (const relative of ['manifests', '.devcontainer', 'bootstrap/templates',
    'packages/agent-plugin/plugin.json',
    'packages/agent-plugin/automations']) {
    const destination = path.join(temporaryRoot, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await import('node:fs/promises').then(({ cp }) => cp(path.join(root, relative), destination, { recursive: true }));
  }
  const lockPath = path.join(temporaryRoot, 'manifests/sources.lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  for (const source of lock.sources) source.verified = true;
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  await assert.rejects(validateDistribution(temporaryRoot), /source admission requires explicit/);
});

test('bootstrap manifest is idempotent-contract input, not a control plane', async () => {
  const manifest = await validateBootstrapManifest(mechanicsRoot);
  assert.equal(manifest.controlPlane.repository, 'agentic-delivery-lab/agentic-delivery');
  assert.equal(manifest.architecture.repository, 'agentic-delivery-lab/agentic-delivery-architecture');
  assert.equal(manifest.architecture.contentSha256, 'afac7167f6f9d9a9d21d6a9083dbc22b7c86e7979a02546731ef7de2572dcb18');
  assert.deepEqual(manifest.architecture.affectedIdentifiers, ['urn:agentic-delivery:architecture:authority']);
  assert.notEqual(manifest.workflowSource.commit, manifest.controlPlane.commit);
  assert.equal(manifest.files.every((file) => file.mode === 'managed'), true);
  const packageManifest = JSON.parse(await readFile(path.join(root, 'packages/agent-plugin/plugin.json'), 'utf8'));
  assert.equal(packageManifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  const plugin = packageManifest.extensions['io.github.agentic-delivery-lab'];
  assert.equal(plugin.generatedFrom.primitiveSourceCommit, '4ead1fea75312cf96ee0e6bf4eb70df0530ad059');
  assert.equal(plugin.generatedFrom.primitiveContentSha256, 'f0756d16a2fdac674e61abd75f13a9a6a7fb28caaba79774483ad4969dfed28f');
  assert.equal(plugin.generatedFrom.architectureCommit, '039196a4c7c097097b5b92fe2e3203dd178c2266');
  assert.equal(plugin.generatedFrom.architectureContentSha256, 'afac7167f6f9d9a9d21d6a9083dbc22b7c86e7979a02546731ef7de2572dcb18');
  assert.equal(plugin.generatedFrom.automationSourceCommit, 'f3b3bf1ab60f62ebafa44c38c7ce56e908900227');
});

test('Agent Plugin automation projections are hash-pinned and manual', async () => {
  const lock = JSON.parse(await readFile(path.join(root, 'manifests/automation-projections.lock.json'), 'utf8'));
  assert.equal(lock.sourceCommit, 'f3b3bf1ab60f62ebafa44c38c7ce56e908900227');
  assert.deepEqual(lock.templates.map((template) => template.id), ['review-delivery-queue', 'prepare-validation-evidence']);
  for (const template of lock.templates) {
    const projected = await readFile(path.join(root, template.targetPath), 'utf8');
    assert.match(projected, /^---\nversion: 1\n/);
    assert.match(projected, /kind: manual/);
    assert.match(projected, /read[- ]only/i);
  }
});

test('consumer workflow delegates only to the secret-free pinned contract workflow', async () => {
  const workflow = await import('node:fs/promises').then(({ readFile }) => readFile(path.join(root, 'bootstrap/templates/consumer/.github/workflows/agentic-delivery-quality.yml'), 'utf8'));
  assert.ok(workflow.includes('/.github/workflows/agentic-delivery-quality.yml@68ba4c69ced4a659f0e6af54052200642d376456'));
  assert.ok(workflow.includes('controller_commit: f3b3bf1ab60f62ebafa44c38c7ce56e908900227'));
  assert.ok(!workflow.includes('secrets:'));
  assert.match(workflow, /jobs:\n  control-plane-contract:\n    uses:/);
  assert.match(workflow, /    with:\n      controller_commit:/);
  const architectureWorkflow = await import('node:fs/promises').then(({ readFile }) => readFile(path.join(root, 'bootstrap/templates/consumer/.github/workflows/agentic-delivery-architecture-review.yml'), 'utf8'));
  assert.ok(architectureWorkflow.includes('/.github/workflows/agentic-delivery-architecture-review.yml@68ba4c69ced4a659f0e6af54052200642d376456'));
  assert.ok(architectureWorkflow.includes('architecture_commit: 039196a4c7c097097b5b92fe2e3203dd178c2266'));
  assert.ok(architectureWorkflow.includes("affected_identifiers: '[\"urn:agentic-delivery:architecture:authority\"]'"));
  assert.match(architectureWorkflow, /jobs:\n  architecture:\n    uses:/);
  assert.match(architectureWorkflow, /    with:\n      architecture_commit:/);
});

test('bootstrap projects only declared files, records provenance, and is idempotent', async (t) => {
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-consumer-'));
  t.after(() => rm(targetRoot, { recursive: true, force: true }));

  const planned = await bootstrapPlan({ distributionRoot: mechanicsRoot, targetRoot });
  assert.equal(planned.entries.length, 3);
  assert.ok(planned.entries.every((entry) => entry.action === 'create'));

  const applied = await applyBootstrap({ distributionRoot: mechanicsRoot, targetRoot });
  assert.equal(applied.applied, true);
  const lock = JSON.parse(await readFile(path.join(targetRoot, '.agentic-delivery/distribution.lock.json'), 'utf8'));
  assert.match(lock.$schema, /consumer-distribution-lock\.v1\.schema\.json$/);
  assert.equal(lock.schemaVersion, 1);
  assert.equal(lock.files.length, 3);
  assert.equal(lock.architecture.contentSha256, 'afac7167f6f9d9a9d21d6a9083dbc22b7c86e7979a02546731ef7de2572dcb18');
  const second = await applyBootstrap({ distributionRoot: mechanicsRoot, targetRoot });
  assert.ok(second.entries.every((entry) => entry.action === 'unchanged'));
});

test('bootstrap preflights conflicts and requires explicit force before overwrite', async (t) => {
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-consumer-conflict-'));
  t.after(() => rm(targetRoot, { recursive: true, force: true }));
  await applyBootstrap({ distributionRoot: mechanicsRoot, targetRoot });
  const managed = path.join(targetRoot, '.github/workflows/agentic-delivery-quality.yml');
  await writeFile(managed, 'local change\n');
  await assert.rejects(
    applyBootstrap({ distributionRoot: mechanicsRoot, targetRoot }),
    /local changes in managed files/,
  );
  assert.equal(await readFile(managed, 'utf8'), 'local change\n');
  await applyBootstrap({ distributionRoot: mechanicsRoot, targetRoot, force: true });
  assert.notEqual(await readFile(managed, 'utf8'), 'local change\n');
});

test('bootstrap leaves repository-local CI workflows independent', async (t) => {
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-consumer-local-ci-'));
  t.after(() => rm(targetRoot, { recursive: true, force: true }));
  const localWorkflow = path.join(targetRoot, '.github/workflows/repository-ci.yml');
  const localContent = `name: repository-ci\n\non:\n  push:\n\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo local-ci\n`;
  await mkdir(path.dirname(localWorkflow), { recursive: true });
  await writeFile(localWorkflow, localContent);

  const result = await applyBootstrap({ distributionRoot: mechanicsRoot, targetRoot });

  assert.equal(await readFile(localWorkflow, 'utf8'), localContent);
  assert.ok(result.entries.every((entry) => entry.target !== '.github/workflows/repository-ci.yml'));
});

test('agent promotion creates a provenance-complete projection and replaces only owned stale files', async (t) => {
  const primitiveRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-primitives-'));
  const privateRoot = await mkdtemp(path.join(os.tmpdir(), 'agentic-delivery-private-'));
  t.after(() => Promise.all([
    rm(primitiveRoot, { recursive: true, force: true }),
    rm(privateRoot, { recursive: true, force: true }),
  ]));
  await mkdir(path.join(primitiveRoot, 'agents/copilot'), { recursive: true });
  await mkdir(path.join(primitiveRoot, 'manifests'), { recursive: true });
  await writeFile(path.join(primitiveRoot, 'manifests/primitive-release.json'), JSON.stringify({
    schemaVersion: 1,
    releaseId: 'urn:agentic-delivery:primitive-release:0.1.0-draft.1',
    version: '0.1.0-draft.1',
    status: 'draft',
    sourceCommit: '0123456789abcdef0123456789abcdef01234567',
    capabilityPolicyVersion: '1.0.0',
  }));
  const source = `---\nname: example-reviewer\ndescription: Read-only example reviewer\ntools: [codebase]\n---\n\n<!-- agentic-primitive: {"id":"example-reviewer","adrs":["ADR-0018"],"domains":["agentic-delivery-control-plane"]} -->\n\nReview the approved change.\n`;
  await writeFile(path.join(primitiveRoot, 'agents/copilot/example-reviewer.agent.md'), source);
  await mkdir(path.join(privateRoot, 'agents'), { recursive: true });
  await mkdir(path.join(privateRoot, 'provenance'), { recursive: true });
  await writeFile(path.join(privateRoot, 'provenance/agents.lock.json'), JSON.stringify({
    schemaVersion: 1,
    canonicalRepository: 'agentic-delivery-lab/agentic-delivery-primitives',
    agents: [],
  }));

  const planned = await promotionPlan({ primitiveRoot, privateRoot, promotedAt: '2026-09-21T12:00:00Z' });
  assert.deepEqual(planned.actions.map((action) => action.action), ['create']);
  const promoted = await promoteAgentProjections({ primitiveRoot, privateRoot, promotedAt: '2026-09-21T12:00:00Z' });
  assert.equal(promoted.applied, true);
  const lock = JSON.parse(await readFile(path.join(privateRoot, 'provenance/agents.lock.json'), 'utf8'));
  assert.equal(lock.schemaVersion, 2);
  assert.equal(lock.canonicalRepository, 'agentic-delivery-lab/agentic-delivery-agent-customizations');
  assert.equal(lock.canonicalRepositoryId, 1380894656);
  assert.equal(lock.agents[0].sourceRepository, lock.canonicalRepository);
  assert.equal(lock.agents[0].sourceRepositoryId, lock.canonicalRepositoryId);
  assert.equal(lock.agents[0].primitiveId, 'urn:agentic-delivery:primitive:example-reviewer');
  assert.equal(lock.agents[0].sourceRef, lock.agents[0].sourceCommit);
  assert.equal(await readFile(path.join(privateRoot, 'agents/example-reviewer.agent.md'), 'utf8'), source);

  await writeFile(path.join(privateRoot, 'agents/stale.agent.md'), '---\nname: stale\ndescription: Stale\ntools: [codebase]\n---\n');
  const staleLock = { ...lock, schemaVersion: 1,
    $schema: 'https://github.com/agentic-delivery-lab/agentic-delivery/blob/main/schemas/agent-publication-lock.v1.schema.json',
    canonicalRepository: 'agentic-delivery-lab/agentic-delivery-primitives', agents: [{
    primitiveId: 'urn:agentic-delivery:primitive:stale',
    agentId: 'stale',
    targetPath: 'agents/stale.agent.md',
    sourceRepository: 'agentic-delivery-lab/agentic-delivery-primitives',
    sourceCommit: '0123456789abcdef0123456789abcdef01234567',
    sourceRef: '0123456789abcdef0123456789abcdef01234567',
    contentSha256: '0'.repeat(64),
    governingAdrs: ['urn:agentic-delivery:adr:0018'],
    toolPolicyVersion: '1.0.0',
    promotionRelease: 'urn:agentic-delivery:primitive-release:0.1.0-draft.1',
    promotedAt: '2026-09-21T12:00:00Z',
    compatibilityTargets: ['github-copilot'],
  }] };
  delete staleLock.canonicalRepositoryId;
  await writeFile(path.join(privateRoot, 'provenance/agents.lock.json'), JSON.stringify(staleLock));
  await assert.rejects(promoteAgentProjections({ primitiveRoot, privateRoot }), /Agent projection conflicts/);
});
