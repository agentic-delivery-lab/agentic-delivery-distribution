// Distribution-owned launcher. The pinned Control Plane owns workspace behavior.
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const source = {
  repository: 'agentic-delivery-lab/agentic-delivery', repositoryId: 1358455028,
  commit: 'f61fac47a4447cc18d944a1dfb3c27088c4da3fa',
  workspaceSha256: '455cb3e9273f00145c6cf30427cd8337caa09be9c110b93d9c0578f1559529d4',
  validatorSha256: 'ad70451f8065ee0c7a4ed678ef9c4bd260ca8baedb18be80fec093b9a323bf07',
  starterSha256: 'd104b6c7a898a75620166717c1c63fe2292c88f77ac9d2c5001276d7385c16c1',
  issueValidatorSha256: 'c4db3f614fe032401efd470f8f1c8098fec39552810964e5d3f8b3a399d741ad',
  guardRepository: 'agentic-delivery-lab/agentic-delivery-agent-customizations', guardRepositoryId: 1380894656,
  guardCommit: '4ead1fea75312cf96ee0e6bf4eb70df0530ad059',
  guardSha256: '53b67aa620bfde5166db61eb8e2876b171abe7071f6ad05c762b58b6587df06a',
};
const fail = message => { throw new Error(message); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const here = path.dirname(fileURLToPath(import.meta.url));

async function observe(filename, privateFile = false, maxBytes = 128n * 1024n * 1024n) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || await realpath(filename) !== filename) fail('Noncanonical file.');
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || ![0n, BigInt(process.getuid())].includes(before.uid)
    || (before.mode & (privateFile ? 0o077n : 0o022n)) !== 0n || before.size > maxBytes) fail('Unsupported file.');
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    const identical = x => ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].every(k => x[k] === before[k]);
    if (!identical(opened)) fail('File changed.');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const chunks = [];
    let offset = 0;
    while (offset < Number(before.size)) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset);
      if (!bytesRead) fail('File changed.');
      const part = buffer.subarray(0, bytesRead);
      hash.update(part);
      if (privateFile) chunks.push(Buffer.from(part));
      offset += bytesRead;
    }
    const extra = await handle.read(buffer, 0, 1, offset);
    if (extra.bytesRead || !identical(await handle.stat({ bigint: true })) || !identical(await lstat(filename, { bigint: true }))
      || await realpath(filename) !== filename) fail('File changed.');
    return { bytes: privateFile ? Buffer.concat(chunks) : null, observation: { path: filename, sha256: hash.digest('hex'), size: offset,
      mode: Number(before.mode & 0o7777n), ownerUid: Number(before.uid) } };
  } finally { await handle.close(); }
}

async function main() {
  if (process.platform !== 'linux' || !process.getuid) fail('Linux workspace profile required.');
  const profileFile = await observe(path.join(path.dirname(here), '.git/agentic-delivery-workspace-profile.json'), true);
  const p = JSON.parse(profileFile.bytes);
  if (p.schemaVersion !== 1 || !same(p.source, source) || !/^[1-9][0-9]*$/.test(String(p.repositoryId))
    || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(p.repository ?? '')
    || await realpath(p.root) !== p.root || here !== path.join(p.root, '.agentic-delivery')
    || await realpath(p.controlPlaneRoot) !== p.controlPlaneRoot || await realpath(p.primitivesRoot) !== p.primitivesRoot
    || Object.keys(p.tools ?? {}).sort().join() !== 'findmnt,gh,git,node,python') fail('Invalid workspace profile.');
  const launcher = await observe(fileURLToPath(import.meta.url));
  if (launcher.observation.sha256 !== p.launcherSha256) fail('Workspace launcher changed.');
  for (const [name, expected] of Object.entries(p.tools)) {
    const actual = await observe(expected.path, false, name === 'node' ? 256n * 1024n * 1024n : undefined);
    if (!same(actual.observation, expected)) fail(`Workspace tool changed: ${name}.`);
    await access(expected.path, constants.X_OK);
  }
  if (await realpath(process.execPath) !== p.tools.node.path) fail('Node differs from the admitted tool.');
  const dirs = [...new Set(['git', 'gh', 'findmnt'].map(name => path.dirname(p.tools[name].path)))];
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const env = { PATH: dirs.join(path.delimiter), HOME: process.env.HOME ?? '',
    ...(process.env.GH_CONFIG_DIR ? { GH_CONFIG_DIR: process.env.GH_CONFIG_DIR } : {}),
    ...(token ? { GH_TOKEN: token } : {}),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' };
  for (const name of ['git', 'gh', 'findmnt']) {
    let found;
    for (const dir of dirs) {
      try { await access(path.join(dir, name), constants.X_OK); found = await realpath(path.join(dir, name)); break; }
      catch (error) { if (error.code !== 'ENOENT' && error.code !== 'EACCES') throw error; }
    }
    if (found !== p.tools[name].path) fail('Workspace tool path is shadowed.');
  }
  const { stdout } = await exec(p.tools.git.path, ['--no-replace-objects', '--no-lazy-fetch',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', p.controlPlaneRoot,
    'cat-file', 'blob', `${source.commit}:scripts/managed-workspace.py`],
  { env, encoding: 'buffer', timeout: 15000, maxBuffer: 1024 * 1024 });
  if (sha(stdout) !== source.workspaceSha256) fail('Control Plane workspace source changed.');
  const sources = {};
  for (const [name, expected] of [['validate-branch-name.mjs', source.validatorSha256],
    ['start-issue-branch.mjs', source.starterSha256], ['validate-source-issue.mjs', source.issueValidatorSha256]]) {
    const result = await exec(p.tools.git.path, ['--no-replace-objects', '--no-lazy-fetch',
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', p.controlPlaneRoot,
      'cat-file', 'blob', `${source.commit}:scripts/${name}`],
    { env, encoding: 'buffer', timeout: 15000, maxBuffer: 1024 * 1024 });
    if (sha(result.stdout) !== expected) fail('Control Plane helper source changed.');
    sources[name] = result.stdout;
  }
  // The canonical modules resolve their own file URLs and relative imports.
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'agentic-workspace-'));
  try {
    for (const [name, bytes] of Object.entries({ ...sources, 'managed-workspace.py': stdout })) {
      await writeFile(path.join(temporary, name), bytes, { mode: 0o600, flag: 'wx' });
    }
    const { validateBranchName } = await import(pathToFileURL(path.join(temporary, 'validate-branch-name.mjs')).href);
    const [action, ...args] = process.argv.slice(2);
    if (action === 'lint') {
      if (args[0] === '--') args.shift();
      if (args.length !== 1) fail('Expected one branch name.');
      validateBranchName(args[0]);
      return;
    }
    let branch, operation;
    if (action === 'start') {
      if (args.length !== 3 || !/^[1-9][0-9]*$/.test(args[1])) fail('Expected type, issue number and summary.');
      branch = `${args[0]}/issue-${args[1]}-${args[2]}`;
      operation = ['start'];
    } else if (action === 'run' || action === 'finish') {
      branch = args.shift();
      if (action === 'run') {
        if (args[0] === '--') args.shift();
        if (!args.length) fail('An explicit task command is required.');
        // The Control Plane needs hosting credentials for its observations.
        // Do not forward those credentials to the arbitrary task command.
        // exec preserves the lease descriptor passed by the Control Plane.
        const isolatedExec = 'import os,sys; e={k:v for k,v in os.environ.items() if k not in ("GH_TOKEN","GITHUB_TOKEN","GH_CONFIG_DIR")}; os.execvpe(sys.argv[1],sys.argv[1:],e)';
        operation = ['run', '--', p.tools.python.path, '-I', '-c', isolatedExec, ...args];
      } else operation = [action, ...args];
    } else if (action === 'check' && !args.length) operation = ['check'];
    else fail('Expected start, lint, run, finish or check.');
    if (branch) validateBranchName(branch);
    const owner = process.env.AGENTIC_DELIVERY_WORKSPACE_OWNER;
    if (branch && !/^[A-Za-z0-9_-]{1,128}$/.test(owner ?? '')) fail('An explicit workspace owner is required.');
    const monitors = process.env.AGENTIC_DELIVERY_WORKSPACE_SERVICE_MONITORS;
    if (monitors && !path.isAbsolute(monitors)) fail('Service monitor path must be absolute.');
    const bin = path.join(temporary, 'bin');
    await mkdir(bin, { mode: 0o700 });
    for (const [name, tool] of Object.entries(p.tools)) await symlink(tool.path, path.join(bin, name === 'python' ? 'python3' : name));
    env.PATH = [bin, ...dirs].join(path.delimiter);
    if (action === 'start') {
      const { startIssueBranch } = await import(pathToFileURL(path.join(temporary, 'start-issue-branch.mjs')).href);
      const result = await startIssueBranch({ branchType: args[0], issueNumber: args[1], summary: args[2],
        repositoryRoot: p.root, env, managed: { repository: p.repository, repositoryId: p.repositoryId,
          guardCheckout: p.primitivesRoot, owner },
        execFileImpl: (command, argv, options) => {
          if (command !== 'python3') fail('Unexpected helper command.');
          return exec(p.tools.python.path, argv, { ...options, env });
        } });
      process.stdout.write(JSON.stringify(result) + '\n');
      return;
    }
    const argv = ['-I', '-c', stdout.toString('utf8'), '--root', p.root, '--repository', p.repository,
      '--repository-id', String(p.repositoryId), '--guard-checkout', p.primitivesRoot,
      ...(monitors ? ['--service-monitors', monitors] : []),
      ...(branch ? ['--branch', branch, '--owner', owner] : []), ...operation];
    // The Control Plane process owns the lease. Do not terminate it on a timer.
    const child = spawn(p.tools.python.path, argv, { env, stdio: 'inherit' });
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    if (result.signal || result.code === null) fail('Workspace shutdown is uncertain. Inspect before retrying.');
    process.exitCode = result.code;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

main().catch(error => {
  process.stderr.write(`Managed workspace held: ${error.message}\n`);
  process.exitCode = 1;
});
