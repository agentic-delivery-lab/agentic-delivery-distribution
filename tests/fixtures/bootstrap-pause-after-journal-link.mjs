import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const target = process.env.BOOTSTRAP_TEST_JOURNAL_TARGET;
if (!target || !path.isAbsolute(target) || typeof process.send !== 'function') throw new Error('Owned journal target and IPC required.');
const link = fs.promises.link;
fs.promises.link = async (source, destination) => {
  if (path.resolve(String(destination)) === target) {
    const before = process.env.BOOTSTRAP_TEST_JOURNAL_BEFORE_LINK === '1';
    const result = before ? undefined : await link(source, destination);
    process.send({ event: before ? 'initial-journal-staged' : 'initial-journal-linked', source: String(source) });
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
    return result;
  }
  return link(source, destination);
};
syncBuiltinESMExports();
