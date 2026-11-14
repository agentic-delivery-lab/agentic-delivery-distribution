// Projection-mechanics fixtures have no native source admission. This helper
// changes only a copied test lock, never the Distribution working tree.
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function markSyntheticSourcesVerified(distributionRoot) {
  const filename = path.join(distributionRoot, 'manifests/sources.lock.json');
  const lock = JSON.parse(await readFile(filename, 'utf8'));
  for (const id of ['control-plane', 'distribution-workflow']) {
    const sources = lock.sources.filter(source => source.id === id);
    if (sources.length !== 1) throw new Error(`Synthetic fixture must have one ${id} source.`);
    sources[0].verified = true;
  }
  await writeFile(filename, `${JSON.stringify(lock, null, 2)}\n`);
}

export async function copySyntheticBundle(repositoryRoot, destination) {
  await mkdir(path.join(destination, 'bootstrap'), { recursive: true });
  await cp(path.join(repositoryRoot, 'bootstrap/templates'), path.join(destination, 'bootstrap/templates'), { recursive: true });
  await cp(path.join(repositoryRoot, 'manifests'), path.join(destination, 'manifests'), { recursive: true });
  await markSyntheticSourcesVerified(destination);
}
