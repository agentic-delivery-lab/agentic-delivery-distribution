import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { planManagedWorkspace } from './managed-workspace-profile.mjs';
import { fileURLToPath } from 'node:url';
import { applyBootstrap as applyProjection, checkBootstrap, recoverBootstrap, rollbackBootstrap } from './bootstrap-projection.mjs';
import { admitBootstrapSources, requireSourceRoots, withProjectionSnapshot } from './bootstrap-admission.mjs';
export { bootstrapPlan, checkBootstrap, recoverBootstrap, rollbackBootstrap, validateBootstrapManifest } from './bootstrap-projection.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export async function applyBootstrap(options = {}) {
  options = { ...options };
  if (!options.dryRun || options.managedWorkspace) options.sourceRoots = requireSourceRoots(options.sourceRoots);
  if (options.managedWorkspace && options.force) throw new Error('Workspace installation cannot use force.');
  const preview = await applyProjection({ ...options, dryRun: true });
  if (options.dryRun && !options.managedWorkspace) return { ...preview, sourceAdmission: 'not-evaluated' };
  const admitted = await admitBootstrapSources({ distributionRoot: options.distributionRoot ?? repositoryRoot,
    sourceRoots: options.sourceRoots });
  const result = await withProjectionSnapshot(admitted.data, async (snapshot) => {
    const additionalFiles = options.managedWorkspace ? await planManagedWorkspace({
      targetRoot: options.targetRoot ?? process.cwd(), controlPlaneRoot: options.sourceRoots.controlPlaneRoot,
      primitivesRoot: options.sourceRoots.primitivesRoot, config: options.managedWorkspace,
      distributionRoot: snapshot,
    }) : [];
    return applyProjection({ ...options, distributionRoot: snapshot, additionalFiles });
  });
  return { ...result, sourceAdmission: admitted.proof };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = new Set(process.argv.slice(2));
    const distributionRoot = process.env.AGENTIC_DELIVERY_DISTRIBUTION_ROOT || repositoryRoot;
    const targetRoot = process.env.AGENTIC_DELIVERY_TARGET_ROOT || process.cwd();
    if (args.has('--rollback') || args.has('--recover')) {
      if (['--plan', '--apply', '--rollback', '--recover'].filter((mode) => args.has(mode)).length !== 1 || args.has('--force') || args.has('--update') || args.has('--managed-workspace')) {
        throw new Error('Choose exactly one bootstrap apply, plan, rollback or recovery mode; restoration cannot use force or update.');
      }
      const result = await (args.has('--recover') ? recoverBootstrap : rollbackBootstrap)({ targetRoot });
      process.stdout.write(result.restored ? 'Restored the previous consumer state.\n' : 'No interrupted bootstrap requires recovery.\n');
    } else if (!args.has('--plan') && !args.has('--apply')) {
      if (args.has('--update')) throw new Error('Managed update requires explicit --plan or --apply mode.');
      const manifest = await checkBootstrap(distributionRoot);
      process.stdout.write(`bootstrap manifest is valid for ${manifest.controlPlane.commit}.\n`);
    } else {
      let managedWorkspace;
      if (args.has('--managed-workspace')) {
        const configPath = process.env.AGENTIC_DELIVERY_WORKSPACE_CONFIG;
        if (!configPath || !path.isAbsolute(configPath)) throw new Error('An absolute workspace configuration file is required.');
        const info = await lstat(configPath);
        if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 65536) {
          throw new Error('Workspace configuration must be a private owned regular file.');
        }
        managedWorkspace = JSON.parse(await readFile(configPath, 'utf8'));
      }
      const result = await applyBootstrap({
        distributionRoot,
        managedWorkspace,
        sourceRoots: {
          controlPlaneRoot: process.env.AGENTIC_DELIVERY_CONTROL_PLANE_ROOT,
          validationToolRoot: process.env.AGENTIC_DELIVERY_VALIDATION_TOOL_ROOT,
          architectureRoot: process.env.AGENTIC_DELIVERY_ARCHITECTURE_ROOT,
          primitivesRoot: process.env.AGENTIC_DELIVERY_CUSTOMIZATIONS_ROOT,
        },
        targetRoot,
        force: args.has('--force'),
        update: args.has('--update'),
        dryRun: args.has('--plan'),
      });
      for (const name of result.additionalChanges ?? []) process.stdout.write(`Managed workspace target: ${name}.\n`);
      const conflicts = result.entries.filter((entry) => entry.action === 'conflict').length;
      process.stdout.write(`${result.applied ? 'Applied' : 'Planned'} ${result.entries.length} managed file(s); ${conflicts} conflict(s).\n`);
      for (const change of result.workfileChanges.filter((entry) => entry.action !== 'unchanged')) {
        process.stdout.write(`Consumer workfile ${change.target}: ${change.action} private recovery journal ignore rule.\n`);
      }
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
