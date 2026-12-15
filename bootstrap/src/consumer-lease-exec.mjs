// Internal subprocess mechanics only: no source, tool, operation or lease admission.
// A managed caller must obtain and retain an admitted lease, verify source and
// toolchain policy, sanitize its own startup environment, and settle descendants.
// Per-call environment input must match the executor's fixed allowlisted environment.
// Do not wire into supported execution until effective Git configuration, hooks,
// source admission and durable recovery are enforced by that managed caller.
import { spawn } from 'node:child_process';
import { fstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { observeConsumerToolFile } from './consumer-tool-file.mjs';

const MAX_BYTES = 1024 * 1024;
const MAX_TIMEOUT = 30_000;
const OPTIONS = ['cwd', 'env', 'encoding', 'timeout', 'maxBuffer', 'windowsHide'];
const ENVIRONMENT = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'GH_CONFIG_DIR'];
const fail = (message) => { throw new Error(`Consumer lease executor: ${message}`); };

function leaseIdentity(fd) {
  if (!Number.isSafeInteger(fd) || fd < 3 || typeof process.getuid !== 'function') fail('invalid lease descriptor');
  const info = fstatSync(fd, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.uid !== BigInt(process.getuid()) || (info.mode & 0o022n) !== 0n) {
    fail('unsupported lease descriptor');
  }
  return `${info.dev}:${info.ino}`;
}

function sameObservation(left, right) {
  return ['path', 'sha256', 'size', 'mode', 'ownerUid'].every((key) => left[key] === right[key]);
}

function matchesFixedEnvironment(value, base, githubToken) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const allowed = new Set([...ENVIRONMENT, 'GH_TOKEN']);
  if (Object.keys(value).some((key) => !allowed.has(key) || typeof value[key] !== 'string')) return false;
  const expected = { ...base };
  if (githubToken !== null) expected.GH_TOKEN = githubToken;
  const keys = new Set([...Object.keys(value), ...Object.keys(expected)]);
  return [...keys].every((key) => value[key] === expected[key]);
}

/** Build an execFile-compatible adapter; caller-provided observations are not approval. */
export async function createLeaseCommandExecutor({ leaseFd, root, tools, environment } = {}) {
  const lease = leaseIdentity(leaseFd);
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root || await realpath(root) !== root) {
    fail('consumer root must be canonical');
  }
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)
    || Object.keys(tools).sort().join(',') !== 'gh,git') fail('exact Git and GitHub CLI observations are required');
  const selected = {};
  for (const name of ['git', 'gh']) {
    const value = tools[name];
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'mode,ownerUid,path,sha256,size') fail('invalid tool observation');
    selected[name] = { ...value };
    if (!sameObservation(selected[name], await observeConsumerToolFile(selected[name].path))) fail('tool changed');
  }
  if (selected.git.path === selected.gh.path) fail('Git and GitHub CLI must be distinct');
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) fail('explicit environment required');
  const base = Object.fromEntries(ENVIRONMENT.filter((key) => typeof environment[key] === 'string').map((key) => [key, environment[key]]));
  const githubToken = typeof environment.GH_TOKEN === 'string' ? environment.GH_TOKEN : null;
  let uncertain = false;
  let running = false;
  return async (name, args, options = {}) => {
    if (uncertain) fail('prior child shutdown remains uncertain');
    if (running) fail('a child command is already running');
    running = true;
    try {
      if (!['git', 'gh'].includes(name) || !Array.isArray(args) || args.length > 128
        || args.some((arg) => typeof arg !== 'string' || arg.length > 16_384 || arg.includes('\0'))) fail('unsupported command');
      if (!options || typeof options !== 'object' || Array.isArray(options)
        || Object.keys(options).some((key) => !OPTIONS.includes(key)) || options.cwd !== root
        || options.encoding !== 'utf8' || !Number.isSafeInteger(options.timeout) || options.timeout < 1 || options.timeout > MAX_TIMEOUT
        || !Number.isSafeInteger(options.maxBuffer) || options.maxBuffer < 1 || options.maxBuffer > MAX_BYTES
        || (options.windowsHide !== undefined && options.windowsHide !== true)) fail('unsupported child options');
      if (Object.hasOwn(options, 'env') && !matchesFixedEnvironment(options.env, base, githubToken)) {
        fail('per-call environment differs from the fixed executor environment');
      }
      if (leaseIdentity(leaseFd) !== lease || await realpath(root) !== root) fail('workspace or lease changed');
      if (!sameObservation(selected[name], await observeConsumerToolFile(selected[name].path))) fail('tool changed');
      const env = { ...base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
      if (name === 'gh' && githubToken !== null) env.GH_TOKEN = githubToken;
      return await new Promise((resolve, reject) => {
        let child;
        const childArgs = name === 'git' ? ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args] : args;
        try { child = spawn(selected[name].path, childArgs, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', leaseFd] }); }
        catch { reject(new Error('Consumer lease executor: child could not start.')); return; }
        const stdout = []; const stderr = []; let outSize = 0; let errSize = 0;
        let failure = null; let escalation; let watchdog; let settled = false;
        const finish = (error, result) => {
          if (settled) return;
          settled = true; clearTimeout(timer); clearTimeout(escalation); clearTimeout(watchdog);
          if (error) reject(error); else resolve(result);
        };
        const stop = (reason) => {
          if (failure) return;
          failure = reason;
          uncertain = true;
          child.kill('SIGTERM');
          escalation = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }, 2_000);
          watchdog = setTimeout(() => { uncertain = true; finish(new Error('Consumer lease executor: child shutdown remains uncertain.')); }, 5_000);
        };
        const timer = setTimeout(() => stop('child timed out'), options.timeout);
        child.stdout.on('data', (chunk) => { outSize += chunk.length; if (outSize > options.maxBuffer) stop('child output exceeded bound'); else stdout.push(chunk); });
        child.stderr.on('data', (chunk) => { errSize += chunk.length; if (errSize > options.maxBuffer) stop('child output exceeded bound'); else stderr.push(chunk); });
        child.once('error', () => { uncertain = true; finish(new Error('Consumer lease executor: child could not start.')); });
        child.once('close', async (code, signal) => {
          clearTimeout(timer);
          if (failure) { finish(new Error(`Consumer lease executor: ${failure}.`)); return; }
          if (code !== 0 || signal) { uncertain = true; finish(new Error('Consumer lease executor: child failed.')); return; }
          try {
            if (leaseIdentity(leaseFd) !== lease || await realpath(root) !== root
              || !sameObservation(selected[name], await observeConsumerToolFile(selected[name].path))) {
              fail('workspace, lease or tool changed');
            }
          } catch { uncertain = true; finish(new Error('Consumer lease executor: workspace, lease or tool changed.')); return; }
          finish(null, { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
        });
      });
    } finally { running = false; }
  };
}
