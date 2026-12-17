// Optional consumer integration. Control Plane owns the workspace implementation.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { sourceGit, verifyNativeGitSource } from './bootstrap-native-sources.mjs';
import { observeConsumerNodeFile, observeConsumerToolFile } from './consumer-tool-file.mjs';
import { checkConsumerGitConfigObservation } from './consumer-git-config.mjs';
import { projectConsumerAliases } from './consumer-package-aliases.mjs';

const exec = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const WORKSPACE_SOURCE = Object.freeze({
  repository: 'agentic-delivery-lab/agentic-delivery', repositoryId: 1358455028,
  commit: 'f61fac47a4447cc18d944a1dfb3c27088c4da3fa',
  workspaceSha256: '455cb3e9273f00145c6cf30427cd8337caa09be9c110b93d9c0578f1559529d4',
  validatorSha256: 'ad70451f8065ee0c7a4ed678ef9c4bd260ca8baedb18be80fec093b9a323bf07',
  starterSha256: 'd104b6c7a898a75620166717c1c63fe2292c88f77ac9d2c5001276d7385c16c1',
  issueValidatorSha256: 'c4db3f614fe032401efd470f8f1c8098fec39552810964e5d3f8b3a399d741ad',
  guardRepository: 'agentic-delivery-lab/agentic-delivery-agent-customizations', guardRepositoryId: 1380894656,
  guardCommit: '4ead1fea75312cf96ee0e6bf4eb70df0530ad059',
  guardSha256: '53b67aa620bfde5166db61eb8e2876b171abe7071f6ad05c762b58b6587df06a',
});
export const PROFILE_PATH = '.git/agentic-delivery-workspace-profile.json';
export const LAUNCHER_PATH = '.agentic-delivery/workspace.mjs';
/** The Distribution release binds the separately merged workspace source. */
export function validateWorkspaceSourceManifest(manifest, bundle, sourceLock, capabilities) {
  const expected = { schemaVersion: 1, status: bundle.status, bundleVersion: bundle.bundleVersion,
    controlPlane: { repository: WORKSPACE_SOURCE.repository, repositoryId: WORKSPACE_SOURCE.repositoryId,
      commit: WORKSPACE_SOURCE.commit, files: {
        'scripts/managed-workspace.py': WORKSPACE_SOURCE.workspaceSha256,
        'scripts/validate-branch-name.mjs': WORKSPACE_SOURCE.validatorSha256,
        'scripts/start-issue-branch.mjs': WORKSPACE_SOURCE.starterSha256,
        'scripts/validate-source-issue.mjs': WORKSPACE_SOURCE.issueValidatorSha256 } },
    guard: { repository: WORKSPACE_SOURCE.guardRepository, repositoryId: WORKSPACE_SOURCE.guardRepositoryId,
      commit: WORKSPACE_SOURCE.guardCommit, files: {
        'validators/workspace-lifecycle/workspace_guard.py': WORKSPACE_SOURCE.guardSha256 } } };
  const roles = sourceLock.sources?.filter(source => source.id === 'distribution-workspace') ?? [];
  const role = roles[0];
  if (!isDeepStrictEqual(manifest, expected) || !['released', 'draft'].includes(manifest.status)
    || roles.length !== 1 || role.kind !== 'git' || role.repository !== expected.controlPlane.repository
    || role.repositoryId !== expected.controlPlane.repositoryId || role.commit !== expected.controlPlane.commit
    || role.verified !== true || capabilities.sourceCommit !== expected.guard.commit
    || capabilities.primitiveRepository !== expected.guard.repository
    || capabilities.primitiveRepositoryId !== expected.guard.repositoryId) {
    throw new Error('Managed workspace source must match the released source graph and exact file inventory.');
  }
  return manifest;
}
const WORKSPACE_ALIASES = Object.freeze({
  'branch:start': 'node .agentic-delivery/workspace.mjs start',
  'lint:branch': 'node .agentic-delivery/workspace.mjs lint',
});

async function ownedFile(root, relative) {
  const filename = path.join(root, relative);
  try {
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
      throw new Error('Unsupported consumer workfile.');
    }
    if (await realpath(filename) !== filename) throw new Error('Redirected consumer workfile.');
    return { content: await readFile(filename), mode: stat.mode & 0o7777 };
  } catch (error) {
    if (error.code === 'ENOENT') return { content: null, mode: null };
    throw error;
  }
}

function fixedEnvironment(tools) {
  const dirs = [...new Set(['git', 'gh', 'findmnt'].map(name => path.dirname(tools[name].path)))];
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  return { PATH: dirs.join(path.delimiter), HOME: process.env.HOME ?? '',
    ...(process.env.GH_CONFIG_DIR ? { GH_CONFIG_DIR: process.env.GH_CONFIG_DIR } : {}),
    ...(token ? { GH_TOKEN: token } : {}),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
}

async function git(tools, env, root, ...args) {
  const { stdout } = await exec(tools.git.path, ['--no-replace-objects', '--no-lazy-fetch',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, ...args],
  { env, encoding: 'buffer', timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
  return stdout;
}

/** Prepare an opt-in projection. The caller must run native release admission first. */
export async function planManagedWorkspace({ targetRoot, controlPlaneRoot, primitivesRoot, config, distributionRoot }) {
  if (process.platform !== 'linux' || !config || Object.keys(config).sort().join() !== 'repository,repositoryId,tools'
    || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.repository ?? '')
    || !Number.isSafeInteger(config.repositoryId) || config.repositoryId < 1
    || !config.tools || Object.keys(config.tools).sort().join() !== 'findmnt,gh,git,node,python') {
    throw new Error('Managed workspace requires explicit native repository identity and Linux tool paths.');
  }
  const root = path.resolve(targetRoot);
  if (await realpath(root) !== root) throw new Error('Consumer root must be canonical.');
  const tools = {};
  for (const name of ['node', 'git', 'gh', 'python', 'findmnt']) tools[name] = await (name === 'node' ? observeConsumerNodeFile : observeConsumerToolFile)(config.tools[name]);
  if (new Set(Object.values(tools).map(tool => tool.path)).size !== 5) throw new Error('Workspace tools must be distinct.');
  const env = fixedEnvironment(tools);
  for (const name of ['git', 'gh', 'findmnt']) {
    const resolved = await exec('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], { env, timeout: 5000 });
    if (await realpath(resolved.stdout.trim()) !== tools[name].path) throw new Error('Workspace tool path is shadowed.');
  }
  const top = (await git(tools, env, root, 'rev-parse', '--show-toplevel')).toString().trim();
  if (await realpath(top) !== root) throw new Error('Consumer must be the primary Git root.');
  const common = (await git(tools, env, root, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toString().trim();
  const worktree = (await git(tools, env, root, 'rev-parse', '--absolute-git-dir')).toString().trim();
  if (common !== path.join(root, '.git') || worktree !== common || await realpath(common) !== common) {
    throw new Error('Workspace profiles require a canonical primary Git directory.');
  }
  const configObservation = await exec(tools.git.path, ['-C', root, 'config', '--show-scope', '--show-origin', '--null', '--list'],
    { env, encoding: 'buffer', timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
  checkConsumerGitConfigObservation(configObservation.stdout,
    { root, commonGitDir: common, worktreeGitDir: worktree, repository: config.repository });
  const { stdout } = await exec(tools.gh.path, ['api', '--hostname', 'github.com', '--method', 'GET', `repos/${config.repository}`],
    { env, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 });
  const native = JSON.parse(stdout);
  if (native.id !== config.repositoryId || native.full_name !== config.repository || native.default_branch !== 'main' || native.fork !== false) {
    throw new Error('Native consumer identity differs.');
  }
  await verifyNativeGitSource({ root: controlPlaneRoot, repository: WORKSPACE_SOURCE.repository,
    repositoryId: WORKSPACE_SOURCE.repositoryId, commit: WORKSPACE_SOURCE.commit });
  await verifyNativeGitSource({ root: primitivesRoot, repository: WORKSPACE_SOURCE.guardRepository,
    repositoryId: WORKSPACE_SOURCE.guardRepositoryId, commit: WORKSPACE_SOURCE.guardCommit });
  if (digest(await sourceGit(primitivesRoot, 'cat-file', 'blob',
    `${WORKSPACE_SOURCE.guardCommit}:validators/workspace-lifecycle/workspace_guard.py`)) !== WORKSPACE_SOURCE.guardSha256) {
    throw new Error('Canonical workspace guard differs.');
  }
  for (const [file, expected] of [['scripts/managed-workspace.py', WORKSPACE_SOURCE.workspaceSha256],
    ['scripts/validate-branch-name.mjs', WORKSPACE_SOURCE.validatorSha256],
    ['scripts/start-issue-branch.mjs', WORKSPACE_SOURCE.starterSha256],
    ['scripts/validate-source-issue.mjs', WORKSPACE_SOURCE.issueValidatorSha256]]) {
    if (digest(await sourceGit(controlPlaneRoot, 'cat-file', 'blob', `${WORKSPACE_SOURCE.commit}:${file}`)) !== expected) {
      throw new Error('Canonical workspace source differs.');
    }
  }
  const launcher = await readFile(path.join(distributionRoot, 'bootstrap/templates/managed-workspace.mjs'));
  const profile = { schemaVersion: 1, root, repository: config.repository, repositoryId: config.repositoryId,
    controlPlaneRoot: await realpath(controlPlaneRoot), primitivesRoot: await realpath(primitivesRoot), tools, source: WORKSPACE_SOURCE,
    launcherSha256: digest(launcher) };
  const existing = await ownedFile(root, PROFILE_PATH);
  const oldLauncher = await ownedFile(root, LAUNCHER_PATH);
  const pkg = await ownedFile(root, 'package.json');
  if (!pkg.content) throw new Error('Consumer package.json is required.');
  if (existing.content && (existing.mode !== 0o600 || !oldLauncher.content
    || !existing.content.equals(Buffer.from(JSON.stringify(profile, null, 2) + '\n')))) {
    throw new Error('Existing workspace profile requires explicit recovery or removal.');
  }
  if (oldLauncher.content && !oldLauncher.content.equals(launcher)) {
    throw new Error('Existing workspace launcher requires explicit recovery or removal.');
  }
  const packageContent = projectConsumerAliases(pkg.content, WORKSPACE_ALIASES, oldLauncher.content ? WORKSPACE_ALIASES : null);
  const trackedProfile = await git(tools, env, root, 'ls-files', '--cached', '-z', '--', `:(literal)${PROFILE_PATH}`);
  if (trackedProfile.length) throw new Error('The private workspace profile must not be tracked.');
  const file = (name, content, before, mode) => ({ path: name, content, expectedSha256: before.content ? digest(before.content) : null,
    expectedMode: before.mode, mode: before.mode ?? mode });
  return [file('package.json', packageContent, pkg, 0o644), file(LAUNCHER_PATH, launcher, oldLauncher, 0o644),
    file(PROFILE_PATH, Buffer.from(JSON.stringify(profile, null, 2) + '\n'), existing, 0o600)];
}
