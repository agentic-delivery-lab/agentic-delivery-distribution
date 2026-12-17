// Low-level projection/transaction mechanics, not a source-admission boundary.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTransaction, JOURNAL_PATH, restoreTransaction, transactionState, withPrivateIgnoreCheck } from './bootstrap-transaction.mjs';
import { sourceGit } from './bootstrap-native-sources.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifestPath = path.join(repositoryRoot, 'manifests/workflow-bundle.json');
const LOCK_RELATIVE_PATH = '.agentic-delivery/distribution.lock.json';
const IGNORE_RELATIVE_PATH = '.gitignore';
const JOURNAL_IGNORE = Buffer.from(`# Agentic Delivery private recovery journal\n/${JOURNAL_PATH}\n`);
const GIT_JOURNAL = `.git/${JOURNAL_PATH}`;
const LOCK_SCHEMA_ID = 'https://github.com/agentic-delivery-lab/agentic-delivery-distribution/blob/main/manifests/consumer-distribution-lock.v1.schema.json';

function digest(content) {
  return createHash('sha256').update(content).digest('hex');
}

function safeRelativePath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value)
    || !/^[A-Za-z0-9._/-]+$/u.test(value)
    || value.split('/').some((part) => ['', '.', '..'].includes(part) || part.endsWith('.')
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    throw new Error(`${label} must be a canonical portable relative path without traversal or aliases.`);
  }
  return value;
}

function resolveWithin(root, relative, label) {
  const safe = safeRelativePath(relative, label);
  const absoluteRoot = path.resolve(root);
  const resolved = path.resolve(absoluteRoot, safe);
  const relativeToRoot = path.relative(absoluteRoot, resolved);
  if (relativeToRoot === '' || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
    throw new Error(`${label} escapes its root.`);
  }
  return resolved;
}

/** Reject existing redirected ancestors. Requires a trusted single-writer tree;
 * path-based Node operations do not isolate concurrent hostile renames. */
async function resolveFilePath(root, relative, label) {
  const resolved = resolveWithin(root, relative, label);
  const absoluteRoot = path.resolve(root);
  const rootStats = await lstat(absoluteRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error(`${label} root violates the directory boundary.`);
  }
  const parent = path.dirname(resolved);
  let directory = path.parse(parent).root;
  for (const segment of parent.slice(directory.length).split(path.sep).filter(Boolean)) {
    directory = path.join(directory, segment);
    try {
      const stats = await lstat(directory);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(`${label} has a symbolic-link or non-directory boundary at ${directory}.`);
      }
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return resolved;
}

async function regularFile(filePath, label) {
  const stats = await lstat(filePath);
  if (!stats.isFile()) throw new Error(`${label} must be a regular file.`);
  return readFile(filePath);
}

function journalIgnoreContent(existing) {
  const input = existing ?? Buffer.alloc(0);
  const desired = JOURNAL_IGNORE;
  if (input.length >= desired.length && input.subarray(-desired.length).equals(desired)) return input;
  const separator = input.length && input[input.length - 1] !== 0x0a ? Buffer.from('\n') : Buffer.alloc(0);
  return Buffer.concat([input, separator, desired]);
}

async function existingTarget(targetPath, maxBytes = Infinity) {
  try {
    const stats = await lstat(targetPath);
    if (stats.isSymbolicLink()) throw new Error(`Refusing to follow symbolic-link target ${targetPath}.`);
    if (!stats.isFile()) throw new Error(`Bootstrap target ${targetPath} is not a regular file.`);
    if (stats.size > maxBytes) throw new Error('Consumer workfile exceeds the supported size bound.');
    return { exists: true, content: await readFile(targetPath), fileMode: stats.mode & 0o7777 };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, content: null, fileMode: null };
    throw error;
  }
}

async function rejectTrackedJournal(root) {
  let metadata;
  try { metadata = await lstat(path.join(root, '.git')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (metadata.isSymbolicLink() || (!metadata.isDirectory() && !metadata.isFile())) {
    throw new Error('Consumer Git metadata is not a supported repository boundary.');
  }
  let tracked;
  try { tracked = await sourceGit(root, 'ls-files', '--cached', '-z', '--', `:(literal)${JOURNAL_PATH}`); }
  catch { throw new Error('Consumer Git index cannot be inspected; preserve the recovery journal.'); }
  if (tracked.length) throw new Error('Consumer recovery journal is tracked; remove it from the index only after review.');
}

async function protectJournal(root, restoredIgnore) {
  let metadata;
  for (let current = root; ; current = path.dirname(current)) {
    try { metadata = await lstat(path.join(current, '.git')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (metadata) {
      if (current !== root) throw new Error('Bootstrap consumer must be the Git worktree root.');
      break;
    }
    if (path.dirname(current) === current) return;
  }
  await rejectTrackedJournal(root);
  const top = (await sourceGit(root, 'rev-parse', '--show-toplevel')).toString().trim();
  if (await realpath(top) !== await realpath(root)) throw new Error('Unsupported consumer Git worktree.');
  const ignored = async () => {
    for (const ignoreCase of ['false', 'true']) {
      try { await sourceGit(root, '-c', `core.ignoreCase=${ignoreCase}`, 'check-ignore', '--no-index', '--quiet', '--', JOURNAL_PATH); }
      catch (error) { if (error.code === 1) return false; throw error; }
    }
    return true;
  };
  const common = (await sourceGit(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toString().trim();
  const exclude = (await sourceGit(root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude')).toString().trim();
  const directory = path.dirname(exclude);
  const expectedDirectory = path.join(await realpath(common), 'info');
  if (path.resolve(directory) !== expectedDirectory || path.basename(exclude) !== 'exclude') {
    throw new Error('Unsupported consumer Git exclusion path.');
  }
  try { await mkdir(directory, { mode: 0o700 }); await syncDirectory(path.dirname(directory)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const directoryInfo = await lstat(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.uid !== process.getuid() || await realpath(directory) !== expectedDirectory) {
    throw new Error('Consumer Git exclusion directory ownership is uncertain.');
  }
  // This local Git exclusion protects the journal before the managed
  // .gitignore is installed. Preserve existing rules and retain the exclusion.
  const handle = await open(exclude, constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || info.size > 1024 * 1024) {
      throw new Error('Consumer Git exclusion ownership is uncertain.');
    }
    const prior = await handle.readFile();
    const rule = `/${JOURNAL_PATH}`;
    if (prior.toString('utf8').trimEnd().split(/\r?\n/u).at(-1) !== rule) {
      await handle.writeFile(`${prior.length && prior.at(-1) !== 10 ? '\n' : ''}${rule}\n`);
      await handle.sync();
    }
  } finally { await handle.close(); }
  await syncDirectory(directory);
  if (!await ignored()) throw new Error('Consumer ignore rules override private journal protection.');
  if (restoredIgnore && restoredIgnore.includes(0x21)) {
    // Test the restored root ignore file with Git itself. Its negations can
    // override info/exclude while the live journal still contains prior bytes.
    const gitDirectory = (await sourceGit(root, 'rev-parse', '--absolute-git-dir')).toString().trim();
    await withPrivateIgnoreCheck(root, restoredIgnore, async (sandbox) => {
      for (const ignoreCase of ['false', 'true']) {
        try { await sourceGit(sandbox, `--git-dir=${gitDirectory}`, `--work-tree=${sandbox}`, '-c', `core.ignoreCase=${ignoreCase}`, 'check-ignore', '--no-index', '--quiet', '--', JOURNAL_PATH); }
        catch (error) {
          if (error.code === 1) throw new Error('Restored consumer ignore rules would expose the private journal; revise those rules before rollback.');
          throw error;
        }
      }
    });
  }
}

function priorOwnershipLock(content) {
  if (content.length > 4 * 1024 * 1024) throw new Error('Prior consumer lock exceeds the supported ownership bound.');
  let lock;
  try { lock = JSON.parse(content.toString('utf8')); }
  catch { throw new Error('Prior consumer ownership lock is invalid JSON.'); }
  const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keys = (value, required, allowed = required) => record(value)
    && required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.includes(key));
  const source = (value, repository) => keys(value, ['repository', 'commit'], ['repository', 'commit', 'contracts'])
    && value.repository === repository && typeof value.commit === 'string' && /^[0-9a-f]{40}$/u.test(value.commit)
    && (!Object.hasOwn(value, 'contracts') || record(value.contracts));
  if (!keys(lock, ['$schema', 'schemaVersion', 'bundleVersion', 'status', 'controlPlane', 'architecture', 'workflowSource', 'files'])
    || lock.$schema !== LOCK_SCHEMA_ID || lock.schemaVersion !== 1
    || typeof lock.bundleVersion !== 'string' || !lock.bundleVersion || lock.bundleVersion.length > 128
    || !['draft', 'released', 'withdrawn'].includes(lock.status)
    || !source(lock.controlPlane, 'agentic-delivery-lab/agentic-delivery')
    || !source(lock.workflowSource, 'agentic-delivery-lab/agentic-delivery')
    || !keys(lock.architecture, ['repository', 'commit', 'contentSha256', 'affectedIdentifiers'])
    || lock.architecture.repository !== 'agentic-delivery-lab/agentic-delivery-architecture'
    || typeof lock.architecture.commit !== 'string' || !/^[0-9a-f]{40}$/u.test(lock.architecture.commit)
    || typeof lock.architecture.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(lock.architecture.contentSha256)
    || !Array.isArray(lock.architecture.affectedIdentifiers) || !lock.architecture.affectedIdentifiers.length
    || lock.architecture.affectedIdentifiers.some((id) => typeof id !== 'string' || !id)
    || !Array.isArray(lock.files) || !lock.files.length || lock.files.length > 1024) throw new Error('Prior consumer ownership lock has an unsupported or invalid contract.');
  const targets = [LOCK_RELATIVE_PATH, JOURNAL_PATH];
  for (const file of lock.files) {
    if (!keys(file, ['source', 'target', 'mode', 'sourceSha256']) || !['managed', 'generated'].includes(file.mode)
      || typeof file.sourceSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(file.sourceSha256)) throw new Error('Prior consumer ownership record is invalid.');
    safeRelativePath(file.source, 'prior source path');
    const target = safeRelativePath(file.target, 'prior target path').toLowerCase();
    if (targets.some((prior) => prior === target || prior.startsWith(`${target}/`) || target.startsWith(`${prior}/`))) throw new Error('Prior consumer lock contains overlapping or reserved target paths.');
    targets.push(target);
  }
  return lock; // Local ownership evidence only; not release/native-identity admission.
}

async function syncDirectory(directory) {
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function atomicWrite(root, relative, content, mode = 0o644, ownership) {
  const filePath = await resolveFilePath(root, relative, `target ${relative}`);
  await existingTarget(filePath);
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o755 });
  await resolveFilePath(root, relative, `target ${relative}`);
  const temporaryRelative = `${relative}.tmp-${randomUUID()}`;
  const temporary = await resolveFilePath(root, temporaryRelative, 'temporary target');
  await ownership?.reserve(temporaryRelative);
  let created = false;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    created = true;
    try {
      const info = await handle.stat({ bigint: true });
      await ownership?.created(temporaryRelative, { device: String(info.dev), inode: String(info.ino) });
      await handle.writeFile(content);
      await handle.chmod(mode);
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, filePath);
    // Persist new ancestor directory entries too, not only the final rename.
    for (let directory = path.dirname(filePath); ; directory = path.dirname(directory)) {
      await syncDirectory(directory);
      if (directory === path.resolve(root)) break;
    }
  } finally {
    if (created) await rm(temporary, { force: true });
  }
}

export async function validateBootstrapManifest(root = repositoryRoot) {
  const input = await resolveFilePath(root, 'manifests/workflow-bundle.json', 'manifest path');
  const manifest = JSON.parse(await regularFile(input, 'manifest'));
  const errors = [];
  const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keys = (value, required, allowed = required) => record(value)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => allowed.includes(key));
  const sha = (value, length) => typeof value === 'string'
    && (length === 40 ? /^[0-9a-f]{40}$/u : /^[0-9a-f]{64}$/u).test(value);
  const source = (value, repository, extra = []) => keys(value, ['repository', 'commit', ...extra])
    && value.repository === repository && sha(value.commit, 40);
  const required = ['schemaVersion', 'bundleVersion', 'status', 'controlPlane', 'architecture', 'workflowSource', 'files'];
  if (!keys(manifest, required, [...required, '$schema']) || manifest.schemaVersion !== 1) {
    throw new Error('distribution manifest must use the supported workflow bundle v1 contract.');
  }
  if (typeof manifest.bundleVersion !== 'string' || !manifest.bundleVersion.trim()
    || manifest.bundleVersion.length > 128) errors.push('bundle version must be a nonempty bounded string');
  if (!['draft', 'released'].includes(manifest.status)) errors.push('bundle status must be draft or released; withdrawn bundles cannot be installed');
  if (!source(manifest.controlPlane, 'agentic-delivery-lab/agentic-delivery', ['contracts'])) errors.push('control-plane repository and immutable commit must match the supported source contract');
  const contracts = manifest.controlPlane?.contracts;
  if (!keys(contracts, ['eventEnvelope', 'lifecycle', 'stateMachine'])
    || contracts.eventEnvelope !== 1 || contracts.lifecycle !== '1.0.0' || contracts.stateMachine !== '1.0.0') {
    errors.push('control-plane contract versions must be eventEnvelope 1, lifecycle 1.0.0 and stateMachine 1.0.0');
  }
  if (!source(manifest.architecture, 'agentic-delivery-lab/agentic-delivery-architecture', ['contentSha256', 'affectedIdentifiers'])
    || !sha(manifest.architecture?.contentSha256, 64)) errors.push('Architecture repository, immutable commit and content digest must match the supported source contract');
  const identifiers = manifest.architecture?.affectedIdentifiers;
  if (!Array.isArray(identifiers) || !identifiers.length
    || identifiers.some((id) => typeof id !== 'string' || !id.trim())) errors.push('Architecture affected identifiers must be nonempty strings');
  if (!source(manifest.workflowSource, 'agentic-delivery-lab/agentic-delivery')) errors.push('workflow repository and immutable commit must match the supported source contract');
  if (!Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 1024
    || manifest.files.some((file) => !keys(file, ['source', 'target', 'mode']) || !['managed', 'generated'].includes(file.mode))) {
    errors.push('workflow bundle files must use the supported source, target and mode contract');
  }
  // Reject malformed structures before path iteration and before reading any
  // source bytes or consumer files. Force replacement cannot bypass this gate.
  if (errors.length) throw new Error(`distribution manifest check failed:\n${errors.join('\n')}`);
  const targets = [LOCK_RELATIVE_PATH, JOURNAL_PATH, IGNORE_RELATIVE_PATH];
  for (const file of manifest.files ?? []) {
    safeRelativePath(file.source, 'source path');
    // ASCII paths and case-folded comparisons conservatively reject aliases
    // even when a consumer uses a case-insensitive filesystem.
    const target = safeRelativePath(file.target, 'target path').toLowerCase();
    if (targets.some((prior) => prior === target || prior.startsWith(`${target}/`) || target.startsWith(`${prior}/`))) {
      errors.push(`overlapping or reserved consumer target path: ${target}`);
    }
    targets.push(target);
  }
  if (errors.length > 0) throw new Error(`distribution manifest check failed:\n${errors.join('\n')}`);
  const sourceLockPath = await resolveFilePath(root, 'manifests/sources.lock.json', 'source lock path');
  const sourceLock = JSON.parse(await regularFile(sourceLockPath, 'source lock'));
  if (!record(sourceLock) || sourceLock.schemaVersion !== 1 || sourceLock.status !== manifest.status
    || !Array.isArray(sourceLock.sources)) throw new Error('Bootstrap source lock has an unsupported contract or bundle status.');
  for (const [id, reference, repositoryId] of [
    ['control-plane', manifest.controlPlane, 1358455028],
    ['architecture', manifest.architecture, 1380894616],
    ['distribution-workflow', manifest.workflowSource, 1358455028],
  ]) {
    const matches = sourceLock.sources.filter((source) => source?.id === id);
    const source = matches[0];
    if (matches.length !== 1 || source.kind !== 'git' || source.repository !== reference.repository
      || source.repositoryId !== repositoryId || source.commit !== reference.commit || source.verified !== true) {
      throw new Error(`Bootstrap source lock must bind exactly one verified ${id} to its canonical repository ID and bundle commit.`);
    }
  }
  // Declared identity consistency only. A local verified flag is not native
  // hosting evidence or producer content/release admission.
  return manifest;
}

/**
 * Resolve the manifest against a checked-out Distribution repository and a
 * consumer working tree without reading or executing anything outside the
 * declared source and target paths.
 */
export async function bootstrapPlan({ distributionRoot = repositoryRoot, targetRoot = process.cwd(), update = false, managedWorkspace = false } = {}) {
  if (typeof update !== 'boolean') throw new Error('Managed update must be explicitly true or false.');
  const manifest = await validateBootstrapManifest(distributionRoot);
  await rejectTrackedJournal(path.resolve(targetRoot));
  const lockPath = await resolveFilePath(targetRoot, LOCK_RELATIVE_PATH, 'consumer lock');
  const priorFile = await existingTarget(lockPath);
  if (update && !priorFile.exists) throw new Error('Managed update requires a prior consumer ownership lock.');
  const prior = update ? priorOwnershipLock(priorFile.content) : null;
  if (update) {
    const history = await transactionState(path.resolve(targetRoot), await transactionIoFor(targetRoot, managedWorkspace));
    if (history && history.status !== 'committed') throw new Error('Interrupted bootstrap requires explicit recovery before update planning.');
    if (history && history.consumerLockSha256 !== null && history.consumerLockSha256 !== digest(priorFile.content)) throw new Error('Prior consumer ownership lock differs from its committed journal; preserve local metadata changes.');
  }
  const owned = new Map();
  for (const file of prior?.files ?? []) {
    if (file.target.toLowerCase() === IGNORE_RELATIVE_PATH) throw new Error('A previously managed .gitignore requires explicit migration before update.');
    const targetPath = await resolveFilePath(targetRoot, file.target, 'prior owned target');
    const current = await existingTarget(targetPath);
    if (!current.exists || digest(current.content) !== file.sourceSha256) throw new Error(`Managed update found a missing or locally changed prior-owned path: ${file.target}`);
    owned.set(file.target.toLowerCase(), { file, current });
  }
  const entries = [];
  for (const file of manifest.files) {
    const sourcePath = await resolveFilePath(distributionRoot, file.source, `source ${file.source}`);
    const targetPath = await resolveFilePath(targetRoot, file.target, `target ${file.target}`);
    const sourceContent = await regularFile(sourcePath, `source ${file.source}`);
    const target = await existingTarget(targetPath);
    const ownership = owned.get(file.target.toLowerCase());
    if (update && ownership && ownership.file.target !== file.target) throw new Error('Managed update requires explicit migration for case-only target changes.');
    if (update && !ownership && target.exists) throw new Error(`Managed update found an unowned target collision: ${file.target}`);
    const sourceSha256 = digest(sourceContent);
    const targetSha256 = target.exists ? digest(target.content) : null;
    entries.push({
      source: file.source,
      target: file.target,
      mode: file.mode,
      sourceSha256,
      targetSha256,
      targetFileMode: target.fileMode,
      action: !target.exists ? 'create' : targetSha256 === sourceSha256 ? 'unchanged' : update ? 'update' : 'conflict',
    });
  }
  const desired = new Set(manifest.files.map((file) => file.target.toLowerCase()));
  for (const { file, current } of owned.values()) {
    if (!desired.has(file.target.toLowerCase())) entries.push({ ...file, targetSha256: digest(current.content), targetFileMode: current.fileMode, action: 'remove' });
  }
  const ignorePath = await resolveFilePath(targetRoot, IGNORE_RELATIVE_PATH, 'consumer ignore file');
  const ignore = await existingTarget(ignorePath, 1024 * 1024);
  const desiredIgnore = journalIgnoreContent(ignore.content);
  const workfileChanges = [{ target: IGNORE_RELATIVE_PATH,
    action: !ignore.exists ? 'create' : desiredIgnore.equals(ignore.content) ? 'unchanged' : 'append',
    targetSha256: ignore.exists ? digest(ignore.content) : null, targetFileMode: ignore.fileMode,
    desiredSha256: digest(desiredIgnore), addition: desiredIgnore.subarray(ignore.content?.length ?? 0).toString('utf8') }];
  return { manifest, targetRoot: path.resolve(targetRoot), entries, workfileChanges,
    priorLockSha256: priorFile.exists ? digest(priorFile.content) : null };
}

function lockFor({ manifest, entries }) {
  return {
    $schema: LOCK_SCHEMA_ID,
    schemaVersion: 1,
    bundleVersion: manifest.bundleVersion,
    status: manifest.status,
    controlPlane: manifest.controlPlane,
    architecture: manifest.architecture,
    workflowSource: manifest.workflowSource,
    files: entries.filter((entry) => entry.action !== 'remove').map(({ source, target, mode, sourceSha256 }) => ({ source, target, mode, sourceSha256 })),
  };
}

/**
 * Apply the thin consumer projection. The complete plan is checked for
 * conflicts before the first write. A durable transaction retains exact prior
 * bytes and modes for failure recovery and explicit rollback.
 * Existing files require explicit `force`; the default is safe and
 * idempotent.
 */
export async function applyBootstrap({ distributionRoot = repositoryRoot, targetRoot = process.cwd(), force = false, dryRun = false, update = false, managedWorkspace = false, additionalFiles = [] } = {}) {
  if (update && force) throw new Error('Choose managed update or reviewed force replacement, not both.');
  const io = await transactionIoFor(targetRoot, managedWorkspace);
  const pending = await transactionState(path.resolve(targetRoot), io);
  if (pending && pending.status !== 'committed') throw new Error('Interrupted bootstrap requires explicit recovery before apply.');
  const plan = await bootstrapPlan({ distributionRoot, targetRoot, update, managedWorkspace });
  const conflicts = plan.entries.filter((entry) => entry.action === 'conflict');
  if (conflicts.length > 0 && !force) {
    throw new Error(`Bootstrap found local changes in managed files: ${conflicts.map((entry) => entry.target).join(', ')}. Re-run with force=true only after review.`);
  }
  const lock = lockFor(plan);
  const lockPath = await resolveFilePath(plan.targetRoot, LOCK_RELATIVE_PATH, 'consumer lock');
  const existingLock = await existingTarget(lockPath);
  if ((existingLock.exists ? digest(existingLock.content) : null) !== plan.priorLockSha256) throw new Error('Consumer provenance lock changed after planning.');
  const lockContent = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`, 'utf8');
  if (existingLock.exists && digest(existingLock.content) !== digest(lockContent) && !force && !update) {
    throw new Error(`Bootstrap provenance lock ${LOCK_RELATIVE_PATH} differs; review the release change or use force=true.`);
  }
  if (dryRun) return { ...plan, lock, lockPath, additionalChanges: additionalFiles.map(({ path }) => path), applied: false };
  const files = [];
  for (const entry of plan.entries) {
    if (entry.action === 'remove') {
      files.push({ path: entry.target, content: null, expectedSha256: entry.targetSha256, expectedMode: entry.targetFileMode });
      continue;
    }
    const sourcePath = await resolveFilePath(distributionRoot, entry.source, `source ${entry.source}`);
    const content = await regularFile(sourcePath, `source ${entry.source}`);
    if (digest(content) !== entry.sourceSha256) throw new Error(`Bootstrap source changed after planning: ${entry.source}`);
    files.push({ path: entry.target, content, expectedSha256: entry.targetSha256, expectedMode: entry.targetFileMode,
      mode: update && entry.targetFileMode !== null ? entry.targetFileMode : 0o644 });
  }
  const ignorePlan = plan.workfileChanges[0];
  const ignorePath = await resolveFilePath(plan.targetRoot, IGNORE_RELATIVE_PATH, 'consumer ignore file');
  const ignore = await existingTarget(ignorePath, 1024 * 1024);
  const ignoreContent = journalIgnoreContent(ignore.content);
  if ((ignore.exists ? digest(ignore.content) : null) !== ignorePlan.targetSha256
    || ignore.fileMode !== ignorePlan.targetFileMode || digest(ignoreContent) !== ignorePlan.desiredSha256) {
    throw new Error('Consumer ignore file changed after planning.');
  }
  files.push({ path: IGNORE_RELATIVE_PATH, content: ignoreContent, expectedSha256: ignorePlan.targetSha256,
    expectedMode: ignorePlan.targetFileMode, mode: ignore.fileMode ?? 0o644 });
  for (const file of additionalFiles) {
    if (!['package.json', '.agentic-delivery/workspace.mjs', '.git/agentic-delivery-workspace-profile.json'].includes(file.path)
      || files.some(existing => existing.path.toLowerCase() === file.path.toLowerCase())) {
      throw new Error('Unsupported or overlapping optional workspace target.');
    }
    files.push(file);
  }
  files.push({ path: LOCK_RELATIVE_PATH, content: lockContent, expectedSha256: existingLock.exists ? digest(existingLock.content) : null,
    expectedMode: existingLock.fileMode, mode: update && existingLock.exists ? existingLock.fileMode : 0o644 });
  const transaction = await applyTransaction(plan.targetRoot, files, io);
  return { ...plan, lock, lockPath, transaction, applied: true };
}

const transactionIo = { resolveFilePath, atomicWrite, syncDirectory, protectJournal };

// Managed workspaces require an entirely clean worktree, including ignored
// files. Keep their private rollback journal in the primary Git directory.
async function transactionIoFor(targetRoot, managedWorkspace = false) {
  const root = path.resolve(targetRoot);
  const exists = async filename => {
    try { return await lstat(filename); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; }
  };
  const directory = path.join(root, '.git');
  const info = await exists(directory);
  const canonical = info?.isDirectory() && info.uid === process.getuid()
    && !(info.mode & 0o022) && await realpath(directory) === directory;
  const metadataJournal = canonical ? await exists(path.join(root, GIT_JOURNAL)) : null;
  const legacyJournal = await exists(path.join(root, JOURNAL_PATH));
  if ((managedWorkspace && !canonical) || (metadataJournal && legacyJournal) || (managedWorkspace && legacyJournal)) {
    throw new Error('Managed workspace requires a canonical primary Git directory without a legacy journal. Preserve and explicitly roll back the legacy installation first.');
  }
  if (!managedWorkspace && !metadataJournal) return transactionIo;
  return { ...transactionIo, journalPath: GIT_JOURNAL, protectJournal: async () => {
    const current = await lstat(directory);
    if (!current.isDirectory() || current.uid !== process.getuid() || (current.mode & 0o022)
      || await realpath(directory) !== directory) throw new Error('Private Git journal boundary changed.');
  } };
}

export async function rollbackBootstrap({ targetRoot = process.cwd() } = {}) {
  return restoreTransaction(path.resolve(targetRoot), { recovery: false }, await transactionIoFor(targetRoot));
}

export async function recoverBootstrap({ targetRoot = process.cwd() } = {}) {
  return restoreTransaction(path.resolve(targetRoot), { recovery: true }, await transactionIoFor(targetRoot));
}

export async function checkBootstrap(root = repositoryRoot) {
  await access(manifestPath);
  return validateBootstrapManifest(root);
}
