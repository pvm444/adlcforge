import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';

export interface BmadPaths {
  installed: boolean;
  legacy: boolean;
  /** Where the values came from. */
  source: 'config' | 'defaults';
  outputFolder: string;
  planningArtifacts: string;
  implementationArtifacts: string;
  projectKnowledge: string;
  warnings: string[];
}

type Obj = Record<string, any>;

function deepMerge(a: Obj, b: Obj): Obj {
  const out: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

async function readToml(file: string): Promise<Obj | undefined> {
  try { return parseToml(await fs.readFile(file, 'utf8')) as Obj; } catch (e: any) {
    if (e && e.code === 'ENOENT') return undefined;
    throw new Error(`${path.basename(file)} could not be read: ${e?.message ?? e}`);
  }
}

const get = (o: Obj, dotted: string): unknown => dotted.split('.').reduce<any>((c, k) => (c && typeof c === 'object' ? c[k] : undefined), o);

/** Expand {project-root} and {output_folder}, then return a path relative to the root. Refuses paths outside the workspace. */
function toRelative(root: string, value: string, outputFolder?: string): string {
  let v = value.replace(/\{project-root\}\/?/g, '').replace(/\{output_folder\}/g, outputFolder ?? '_bmad-output');
  if (path.isAbsolute(v)) v = path.relative(root, v);
  v = path.normalize(v).replace(/\\/g, '/').replace(/\/+$/, '');
  if (v.startsWith('..') || v === '') throw new Error(`BMAD folder "${value}" resolves outside this workspace; refusing to write there.`);
  return v;
}

/**
 * Read BMAD's four central config layers, as bmad-method does, and resolve its output folders.
 * Layers: _bmad/config.toml, config.user.toml, custom/config.toml, custom/config.user.toml.
 */
export async function resolveBmad(root: string): Promise<BmadPaths> {
  const warnings: string[] = [];
  const bmadDir = path.join(root, '_bmad');
  let installed = true;
  try { await fs.access(bmadDir); } catch { installed = false; }
  let legacy = false;
  try { await fs.access(path.join(root, '.bmad-core')); legacy = true; } catch { /* not legacy */ }
  if (legacy && !installed) warnings.push('Found .bmad-core (BMAD v4). adlcforge targets BMAD v6 folders; check the paths below before writing.');

  let merged: Obj = {};
  let found = false;
  if (installed) {
    for (const f of ['config.toml', 'config.user.toml', 'custom/config.toml', 'custom/config.user.toml']) {
      const layer = await readToml(path.join(bmadDir, f));
      if (layer) { merged = deepMerge(merged, layer); found = true; }
    }
    if (!found) warnings.push('_bmad exists but has no config.toml; using BMAD default folders.');
  } else warnings.push('BMAD is not installed here (no _bmad folder); using BMAD default folders. Install bmad-method so skills can read what adlcforge writes.');

  const str = (k: string): string | undefined => { const v = get(merged, k); return typeof v === 'string' && v ? v : undefined; };
  const outRaw = str('core.output_folder') ?? '_bmad-output';
  const outputFolder = toRelative(root, outRaw);
  const planning = str('modules.bmm.planning_artifacts');
  const impl = str('modules.bmm.implementation_artifacts');
  const know = str('modules.bmm.project_knowledge');
  return {
    installed, legacy, source: found ? 'config' : 'defaults', outputFolder, warnings,
    planningArtifacts: toRelative(root, planning ?? `${outputFolder}/planning-artifacts`, outputFolder),
    implementationArtifacts: toRelative(root, impl ?? `${outputFolder}/implementation-artifacts`, outputFolder),
    projectKnowledge: toRelative(root, know ?? 'docs', outputFolder),
  };
}
