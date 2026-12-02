import type { ModuleConfig } from './types';
import { pathMatcher } from './util';

const SOURCE_EXT = /\.(py|js|jsx|ts|tsx|mjs|cjs|java|kt|kts|scala|go|rs|rb|php|cs|cpp|cc|c|h|hpp|swift|m|sql|cbl|cob|vb|groovy)$/i;
const TEST_RE = /(^|\/)(tests?|__tests__|spec|specs|e2e|it)(\/|$)|(\.|_)(test|spec|tests)\.[a-z]+$|Tests?\.(java|kt|cs|scala|groovy)$|(^|\/)test_[^/]+\.py$|_test\.go$/i;
const GENERATED_RE = /(^|\/)(node_modules|vendor|dist|build|target|out|generated|__generated__|\.venv|venv)(\/|$)|\.min\.js$|\.pb\.go$|\.d\.ts$/i;

export const isTestPath = (p: string): boolean => TEST_RE.test(p);
export const isSourcePath = (p: string): boolean => SOURCE_EXT.test(p) && !GENERATED_RE.test(p) && !isTestPath(p);
export const isProductionOrTest = (p: string): boolean => SOURCE_EXT.test(p) && !GENERATED_RE.test(p);
export const isModuleDoc = (p: string): boolean => /(^|\/)(readme|agents|claude)[^/]*\.(md|rst|txt)$/i.test(p) || /(^|\/)docs?\/.+\.(md|rst|txt|adoc)$/i.test(p);

const ROOTS = ['src', 'packages', 'services', 'apps', 'modules', 'lib', 'internal', 'cmd', 'components'];
const NOT_MODULES = new Set(['test', 'tests', 'docs', 'doc', 'scripts', 'build', 'dist', 'config', 'configs', '.github', '.vscode', 'node_modules', 'vendor', 'tools', 'examples', 'migrations', '_bmad', '_bmad-output', '.adlcforge']);

/** Auto-detect modules from the file list when none are configured. */
export function detectModules(files: string[]): ModuleConfig[] {
  const srcFiles = files.filter(isProductionOrTest);
  const found = new Map<string, ModuleConfig>();
  for (const root of ROOTS) {
    const children = new Set<string>();
    for (const f of srcFiles) {
      const parts = f.split('/');
      if (parts[0] === root && parts.length > 2) children.add(parts[1]);
    }
    if (children.size >= 2 || (children.size === 1 && root !== 'src')) {
      for (const c of children) if (!NOT_MODULES.has(c)) found.set(`${root}/${c}`, { name: c, paths: [`${root}/${c}`] });
    }
  }
  if (found.size) return dedupeNames([...found.values()]);
  const top = new Set<string>();
  for (const f of srcFiles) { const parts = f.split('/'); if (parts.length > 1 && !NOT_MODULES.has(parts[0])) top.add(parts[0]); }
  if (top.size) return [...top].sort().map((t) => ({ name: t, paths: [t] }));
  return [{ name: 'app', paths: ['.'] }];
}

function dedupeNames(mods: ModuleConfig[]): ModuleConfig[] {
  const seen = new Map<string, number>();
  return mods.map((m) => {
    const n = (seen.get(m.name) ?? 0) + 1; seen.set(m.name, n);
    return n === 1 ? m : { ...m, name: `${m.name}-${n}` };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveModules(configured: ModuleConfig[] | undefined, files: string[]): ModuleConfig[] {
  return configured && configured.length ? configured : detectModules(files);
}

/** Longest matching path wins, so nested modules work. */
export function makeModuleResolver(modules: ModuleConfig[]): (path: string) => string | undefined {
  const entries = modules.flatMap((m) => m.paths.map((p) => ({ name: m.name, len: p.replace(/\/+$/, '').length, test: pathMatcher(p === '.' ? '' : p) })));
  entries.sort((a, b) => b.len - a.len);
  return (path) => {
    const p = path.replace(/\\/g, '/').replace(/^\.\//, '');
    for (const e of entries) if (e.test(p)) return e.name;
    return undefined;
  };
}

/** Match a path reported by another tool (Sonar, coverage), tolerating extra leading directories. */
export function resolveForeignPath(resolve: (p: string) => string | undefined, path: string): string | undefined {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  for (let skip = 0; skip <= Math.min(3, parts.length - 1); skip++) {
    const m = resolve(parts.slice(skip).join('/'));
    if (m) return m;
  }
  return undefined;
}
