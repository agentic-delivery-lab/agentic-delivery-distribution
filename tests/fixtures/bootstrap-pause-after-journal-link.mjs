import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const target = process.env.BOOTSTRAP_TEST_JOURNAL_TARGET;
if (!target || !path.isAbsolute(target) || typeof process.send !== 'function') throw new Error('Owned journal target and IPC required.');
const link = fs.promises.link;
const writeFile = fs.promises.writeFile;
if (process.env.BOOTSTRAP_TEST_PAUSE_IGNORE_CHECK === '1') {
  fs.promises.writeFile = async (...args) => {
    const result = await writeFile(...args);
    if (path.basename(String(args[0])) === '.gitignore' && path.basename(path.dirname(String(args[0]))) === 'ignore-check') {
      process.send({ event: 'ignore-check-written', source: String(args[0]) });
      setInterval(() => {}, 1_000);
      await new Promise(() => {});
    }
    return result;
  };
}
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
