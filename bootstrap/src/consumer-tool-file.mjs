// Read-only observation. Hashing a file does not approve or execute a tool.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 128 * 1024 * 1024;
const fail = () => { throw new Error('Consumer tool file is not a supported stable executable.'); };
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
  && a.uid === b.uid && a.nlink === b.nlink && a.size === b.size
  && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

async function observeFile(filename, maxBytes) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || path.resolve(filename) !== filename) {
    throw new Error('Consumer tool path must be absolute and canonical.');
  }
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') fail();
  if (await realpath(filename) !== filename) throw new Error('Consumer tool path must be canonical without symbolic links.');
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(maxBytes)
    || (before.mode & 0o022n) !== 0n || (before.mode & 0o111n) === 0n
    || ![0n, BigInt(process.getuid())].includes(before.uid)) fail();
  await access(filename, constants.X_OK);
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!same(before, opened)) fail();
    const hash = createHash('sha256'); const buffer = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (offset < Number(before.size)) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset);
      if (!bytesRead) fail();
      hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    const extra = await handle.read(buffer, 0, 1, offset);
    const after = await handle.stat({ bigint: true }); const named = await lstat(filename, { bigint: true });
    if (extra.bytesRead || !same(before, after) || !same(before, named) || await realpath(filename) !== filename) fail();
    return { path: filename, sha256: hash.digest('hex'), size: offset,
      mode: Number(before.mode & 0o7777n), ownerUid: Number(before.uid) };
  } finally { await handle.close(); }
}

/** Observe an executable without running it. */
export async function observeConsumerToolFile(filename) {
  return observeFile(filename, MAX_BYTES);
}

// Current stock Node distributions can exceed the ordinary tool bound.
export async function observeConsumerNodeFile(filename) {
  return observeFile(filename, 256 * 1024 * 1024);
}

/** Observe a closed three-tool set; this is not toolchain admission. */
export async function observeConsumerToolchain(paths) {
  const names = ['node', 'git', 'gh'];
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)
    || Object.keys(paths).length !== names.length
    || names.some((name) => !Object.hasOwn(paths, name) || typeof paths[name] !== 'string')
    || new Set(names.map((name) => paths[name])).size !== names.length) {
    throw new Error('Consumer toolchain requires three distinct explicit tool paths.');
  }
  const observed = {};
  for (const name of names) observed[name] = await observeConsumerToolFile(paths[name]);
  return observed;
}
