// Read-only config analysis. This does not establish source, tool or runtime admission.
// The caller must obtain the bytes from the selected trusted Git with global and
// system config disabled, and independently bind and stabilize the config files.
import path from 'node:path';

const fail = () => { throw new Error('Unsupported consumer Git configuration observation.'); };
const absolute = (value) => typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value;
const plain = (value) => typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f\x7f]/u.test(value);
const branch = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;

export function checkConsumerGitConfigObservation(bytes, { root, commonGitDir, worktreeGitDir, repository } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 2 * 1024 * 1024
    || !absolute(root) || !absolute(commonGitDir) || !absolute(worktreeGitDir)
    || typeof repository !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/u.test(repository)
    || ['.', '..'].includes(repository.split('/')[1])) fail();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail(); }
  if (!text.endsWith('\0')) fail();
  const fields = text.slice(0, -1).split('\0');
  if (fields.length % 3 || fields.length > 12_288) fail();
  const seen = new Set();
  for (let i = 0; i < fields.length; i += 3) {
    const [scope, origin, entry] = fields.slice(i, i + 3);
    const separator = entry.indexOf('\n');
    if (!['local', 'worktree'].includes(scope) || !origin.startsWith('file:') || !plain(origin)
      || separator < 1) fail();
    const originPath = path.resolve(root, origin.slice(5));
    const expectedOrigin = scope === 'local' ? path.join(commonGitDir, 'config') : path.join(worktreeGitDir, 'config.worktree');
    if (originPath !== expectedOrigin) fail();
    const key = entry.slice(0, separator).toLowerCase(); const value = entry.slice(separator + 1);
    if (!plain(key) || !plain(value) || seen.has(key)) fail();
    seen.add(key);
    if (key === 'core.repositoryformatversion') { if (!['0', '1'].includes(value)) fail(); continue; }
    if (key === 'core.bare') { if (value !== 'false') fail(); continue; }
    if (['core.filemode', 'core.logallrefupdates'].includes(key)) { if (!['true', 'false'].includes(value)) fail(); continue; }
    if (key === 'extensions.worktreeconfig') { if (value !== 'true') fail(); continue; }
    if (['user.name', 'user.email'].includes(key)) { if (!value) fail(); continue; }
    if (key === 'remote.origin.url') {
      const clean = value.replace(/\.git$/u, '').toLowerCase();
      const name = repository.toLowerCase();
      if (![ `https://github.com/${name}`, `git@github.com:${name}`, `ssh://git@github.com/${name}` ].includes(clean)) fail();
      continue;
    }
    if (key === 'remote.origin.fetch') { if (value !== '+refs/heads/*:refs/remotes/origin/*') fail(); continue; }
    const tracking = /^branch\.([a-z0-9][a-z0-9._/-]*)\.(remote|merge)$/u.exec(key);
    if (tracking && branch.test(tracking[1]) && !tracking[1].includes('..') && !tracking[1].includes('//')) {
      if (tracking[2] === 'remote' && !['origin', '.'].includes(value)) fail();
      if (tracking[2] === 'merge' && (!value.startsWith('refs/heads/') || !branch.test(value.slice(11)))) fail();
      continue;
    }
    fail();
  }
  for (const key of ['core.repositoryformatversion', 'core.bare', 'remote.origin.url', 'remote.origin.fetch']) {
    if (!seen.has(key)) fail();
  }
  return { keysChecked: seen.size };
}
