import { approvedFor } from './assumptions';
import { makeModuleResolver } from './modules';
import type { Assessment, Assumption, ModuleConfig } from './types';
import { DIMENSIONS, LEVEL_NAMES } from './types';

const dimName = (id: string): string => DIMENSIONS.find((d) => d.id === id)?.name ?? id;

export interface ToolEnv { assessment?: Assessment; assumptions: Assumption[]; modules: ModuleConfig[] }

export function moduleForPath(modules: ModuleConfig[], p: string): string | undefined {
  return makeModuleResolver(modules)(p.replace(/\\/g, '/').replace(/^\.?\//, ''));
}

const NOT_ASSESSED = 'No assessment exists yet. Ask the user to run "adlcforge: Run assessment" before changing code in a brownfield project.';

export function contextLevel(env: ToolEnv, input: { module?: string; path?: string }): string {
  if (!env.assessment) return NOT_ASSESSED;
  const name = input.module ?? (input.path ? moduleForPath(env.modules, input.path) : undefined);
  if (!name) return `No module found for ${input.path ?? 'the request'}. Known modules: ${env.assessment.modules.map((m) => m.name).join(', ')}.`;
  const m = env.assessment.modules.find((x) => x.name === name);
  if (!m) return `Module "${name}" is not in the latest assessment (commit ${env.assessment.commit.slice(0, 7)}). Known modules: ${env.assessment.modules.map((x) => x.name).join(', ')}.`;
  const gaps = env.assessment.gaps.filter((g) => g.module === name).slice(0, 3);
  return [
    `Module ${m.name}: L${m.level} ${LEVEL_NAMES[m.level]} (assessed at commit ${env.assessment.commit.slice(0, 7)}).`,
    `Agent access: ${m.access}.`,
    ...(m.caps.length ? [`Caps: ${m.caps.map((c) => c.reason).join('; ')}.`] : []),
    `Weakest dimension: ${dimName(m.weakest)} (${m.scores[m.weakest].signal})`,
    ...(gaps.length ? ['Top gaps:', ...gaps.map((g) => `- ${g.title}. ${g.why}`)] : []),
    m.access === 'Read-only analysis' ? 'Do not modify this module. Analyse and report only.' : m.access === 'Review required' ? 'You may propose changes, but they need human review before merge.' : '',
  ].filter(Boolean).join('\n');
}

export function assumptionsFor(env: ToolEnv, module: string): string {
  const all = env.assumptions.filter((a) => a.module === module && !a.facet);
  if (!all.length) return `No assumptions are recorded for ${module}. Do not assume undocumented behaviour is intentional.`;
  const approved = approvedFor(env.assumptions, module).filter((a) => !a.facet);
  const stale = all.filter((a) => a.status === 'stale');
  const conflict = all.filter((a) => a.status === 'conflict');
  return [
    approved.length ? `Approved rules for ${module} (treat as facts):\n${approved.map((a) => `- ${a.id}: ${a.statement} (${a.confidence}, owner ${a.owner})`).join('\n')}` : `No approved rules for ${module} yet.`,
    stale.length ? `STALE, do not rely on without re-confirmation:\n${stale.map((a) => `- ${a.id}: ${a.statement}. ${a.note ?? ''}`).join('\n')}` : '',
    conflict.length ? `CONFLICT, sources disagree; ask a human, do not pick a side:\n${conflict.map((a) => `- ${a.id}: ${a.statement}`).join('\n')}` : '',
    `${all.length - approved.length - stale.length - conflict.length} other item(s) are unapproved and must not be treated as facts.`,
  ].filter(Boolean).join('\n\n');
}

export interface PreflightModule { name: string; level: number; access: string; approved: Assumption[]; warnings: string[] }

export function preflight(env: ToolEnv, paths: string[]): { modules: PreflightModule[]; unmapped: string[]; text: string } {
  const unmapped: string[] = [];
  const names = new Set<string>();
  for (const p of paths) { const m = moduleForPath(env.modules, p); if (m) names.add(m); else unmapped.push(p); }
  const modules: PreflightModule[] = [];
  for (const name of [...names].sort()) {
    const am = env.assessment?.modules.find((x) => x.name === name);
    const warnings: string[] = [];
    if (!am) warnings.push('Module is not in the latest assessment.');
    else if (am.access === 'Read-only analysis') warnings.push('Agents may not change this module.');
    const own = env.assumptions.filter((a) => a.module === name && !a.facet);
    for (const a of own.filter((x) => x.status === 'stale')) warnings.push(`${a.id} is stale: re-confirm before relying on it.`);
    for (const a of own.filter((x) => x.status === 'conflict')) warnings.push(`${a.id} is an unresolved conflict: a human must decide.`);
    modules.push({ name, level: am?.level ?? 0, access: am?.access ?? 'Read-only analysis', approved: approvedFor(env.assumptions, name).filter((a) => !a.facet), warnings });
  }
  const text = [
    env.assessment ? '' : NOT_ASSESSED,
    ...modules.map((m) => [`${m.name}: L${m.level} ${LEVEL_NAMES[m.level]}, ${m.access}.`, ...(m.approved.length ? ['Rules to respect:', ...m.approved.map((a) => `- ${a.id}: ${a.statement}`)] : []), ...m.warnings.map((w) => `WARNING: ${w}`)].join('\n')),
    unmapped.length ? `Paths outside any module: ${unmapped.join(', ')}.` : '',
  ].filter(Boolean).join('\n\n');
  return { modules, unmapped, text };
}
