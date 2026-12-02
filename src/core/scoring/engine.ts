import type { Assessment, Assumption, Cap, Criticality, DimensionId, DimensionScore, Gap, ModuleAssessment, ModuleConfig, ModuleInputs, ProjectConfig, ProjectInputs, Question, ScoringRules } from '../types';
import { DIMENSIONS, LEVEL_NAMES } from '../types';
import { nowIso, round } from '../util';
import { agentContext, documentation, intent, legibility, openCriticalVulns, security, verification } from './dimensions';
import { ACCESS_BY_LEVEL, mergeRules } from './rules';

export interface AssessContext {
  config: ProjectConfig;
  assumptions: Assumption[];
  questions: Question[];
  /** Number of earlier assessments at distinct commits; level 5 needs refresh history. */
  history: number;
  rules?: ScoringRules;
  moduleDocs?: Record<string, number>;
}

const dimIds = DIMENSIONS.map((d) => d.id);

export function weightedOverall(scores: Record<DimensionId, number | null>, rules: ScoringRules): number {
  let sum = 0; let w = 0;
  for (const id of dimIds) { sum += (scores[id] ?? 0) * rules.weights[id]; w += rules.weights[id]; }
  return w ? sum / w : 0;
}

/** Highest level whose overall score and per-dimension minimums are met. */
export function evalLevel(overall: number, scores: Record<DimensionId, number | null>, rules: ScoringRules, history: number): number {
  let level = 0;
  for (let n = 1; n <= 5; n++) {
    if (overall < rules.levelOverall[n - 1]) break;
    const mins = rules.levelMins[n - 1] ?? {};
    let ok = true;
    for (const [dim, min] of Object.entries(mins) as [DimensionId, number][]) if ((scores[dim] ?? -1) < min) ok = false;
    if (n === 5 && history < 2) ok = false;
    if (!ok) break;
    level = n;
  }
  return level;
}

function criticalityOf(mod: ModuleConfig | undefined, assumptions: Assumption[]): Criticality | undefined {
  const fromAssumption = assumptions.find((a) => a.facet?.key === 'criticality' && a.status === 'approved');
  return fromAssumption?.facet?.value ?? mod?.criticality;
}

export function moduleCaps(name: string, m: ModuleInputs, scores: Record<DimensionId, DimensionScore>, assumptions: Assumption[], rules: ScoringRules): Cap[] {
  const caps: Cap[] = [];
  const crit = openCriticalVulns(m);
  if (crit > 0) caps.push({ level: 2, module: name, reason: `${crit} unresolved critical or blocker vulnerabilit${crit === 1 ? 'y' : 'ies'} in ${name}` });
  if (scores.verification.score === null) caps.push({ level: 1, module: name, reason: `No coverage data for ${name}, so behaviour cannot be verified` });
  if (scores.security.score === null) caps.push({ level: 1, module: name, reason: `No security data for ${name}` });
  const rules_ = assumptions.filter((a) => !a.facet);
  const conflicts = rules_.filter((a) => a.status === 'conflict');
  if (conflicts.length) caps.push({ level: 3, module: name, reason: `${conflicts.length} unresolved conflict${conflicts.length === 1 ? '' : 's'} between sources in ${name} (${conflicts.map((c) => c.id).join(', ')})` });
  const stale = rules_.filter((a) => a.status === 'stale');
  if (rules_.length && stale.length / rules_.length > rules.staleShareCapL3) caps.push({ level: 3, module: name, reason: `${stale.length} of ${rules_.length} assumptions in ${name} are stale` });
  return caps;
}

export function accessFor(level: number, criticality: Criticality | undefined, openCrit: number): string {
  if (openCrit > 0 && !criticality) return ACCESS_BY_LEVEL[1];
  if (criticality === 'high' && level < 4 && level >= 3) return ACCESS_BY_LEVEL[2];
  return ACCESS_BY_LEVEL[level];
}

function weakestOf(scores: Record<DimensionId, DimensionScore>): DimensionId {
  let best: DimensionId = 'verification'; let bestV = Infinity;
  for (const id of dimIds) { const v = scores[id].score ?? -1; if (v < bestV) { bestV = v; best = id; } }
  return best;
}

const dimName = (id: DimensionId): string => DIMENSIONS.find((d) => d.id === id)!.name;

export function assess(inputs: ProjectInputs, ctx: AssessContext): Assessment {
  const rules = mergeRules({ ...(ctx.config.scoring ?? {}), ...(ctx.rules ?? {}) });
  const jiraConfigured = !!ctx.config.jira;
  const modules: ModuleAssessment[] = [];

  for (const [name, m] of Object.entries(inputs.modules)) {
    const cfgMod = ctx.config.modules.find((x) => x.name === name);
    const mAssumptions = ctx.assumptions.filter((a) => a.module === name);
    const scores: Record<DimensionId, DimensionScore> = {
      verification: verification(m),
      security: security(m),
      legibility: legibility(m),
      documentation: documentation(m, { assumptions: mAssumptions, ruleCandidates: m.ruleCandidates ?? 0, moduleDocs: ctx.moduleDocs?.[name] ?? 0 }),
      intent: intent(m, jiraConfigured),
      agent: agentContext(m, inputs.project),
    };
    const flat = Object.fromEntries(dimIds.map((id) => [id, scores[id].score])) as Record<DimensionId, number | null>;
    const overall = weightedOverall(flat, rules);
    const rawLevel = evalLevel(overall, flat, rules, ctx.history);
    const caps = moduleCaps(name, m, scores, mAssumptions, rules);
    const level = Math.min(rawLevel, ...caps.map((c) => c.level));
    const criticality = criticalityOf(cfgMod, mAssumptions);
    modules.push({
      name, ncloc: m.ncloc ?? m.sourceFiles * 50, scores, overall: round(overall), rawLevel, level, caps,
      access: accessFor(level, criticality, openCriticalVulns(m)), weakest: weakestOf(scores), criticality,
      openQuestions: ctx.questions.filter((q) => q.module === name && q.status === 'open').length,
    });
  }

  // Project-level dimensions: size-weighted averages of module scores.
  const totalSize = modules.reduce((s, m) => s + Math.max(1, m.ncloc), 0) || 1;
  const dims = DIMENSIONS.map((d) => {
    let sum = 0; let unknownSize = 0;
    for (const m of modules) {
      const w = Math.max(1, m.ncloc);
      const sc = m.scores[d.id].score;
      if (sc === null) unknownSize += w; else sum += sc * w;
    }
    const score = modules.length ? round(sum / totalSize) : 0;
    const worst = [...modules].sort((a, b) => (a.scores[d.id].score ?? -1) - (b.scores[d.id].score ?? -1))[0];
    const unknownShare = unknownSize / totalSize;
    return {
      id: d.id, name: d.name, weight: rules.weights[d.id], score,
      signal: worst ? `${worst.name}: ${worst.scores[d.id].signal}` : 'No modules.',
      confidence: (unknownShare > 0.5 ? 'unknown' : unknownShare > 0 ? 'likely' : 'confirmed') as 'confirmed' | 'likely' | 'unknown',
    };
  });
  const flatProject = Object.fromEntries(dims.map((d) => [d.id, d.score])) as Record<DimensionId, number | null>;
  const overall = round(weightedOverall(flatProject, rules));

  // Project level: size-weighted median of module levels, then project caps.
  const sorted = [...modules].sort((a, b) => a.level - b.level);
  let acc = 0; let medianLevel = 0;
  for (const m of sorted) { acc += Math.max(1, m.ncloc); if (acc >= totalSize / 2) { medianLevel = m.level; break; } }
  const projectCaps: Cap[] = [];
  const vulnMods = modules.filter((m) => m.caps.some((c) => c.level === 2 && /vulnerab/.test(c.reason)));
  if (vulnMods.length) {
    const total = vulnMods.reduce((s, m) => s + openCriticalVulns(inputs.modules[m.name]), 0);
    projectCaps.push({ level: 2, reason: `${total} unresolved critical or blocker vulnerabilities in ${vulnMods.map((m) => m.name).join(', ')}` });
  }
  const rawProject = evalLevel(overall, flatProject, rules, ctx.history);
  const level = Math.min(medianLevel, rawProject, ...projectCaps.map((c) => c.level));

  // Gaps.
  const gaps = buildGaps(modules, inputs, ctx, rules, dims);
  return {
    commit: inputs.commit, assessedAt: nowIso(), overall, level, levelName: LEVEL_NAMES[level],
    caps: projectCaps, nextLevelNeeds: level >= 5 ? [] : nextLevelNeeds(level + 1, overall, flatProject, rules, ctx.history, projectCaps, modules),
    dims, modules: modules.sort((a, b) => a.level - b.level || a.overall - b.overall), gaps, sources: inputs.sources, sonarGate: inputs.project.sonarGate,
  };
}

export function nextLevelNeeds(target: number, overall: number, scores: Record<DimensionId, number | null>, rules: ScoringRules, history: number, caps: Cap[], modules: ModuleAssessment[]): string[] {
  const needs: string[] = [];
  for (const c of caps) if (c.level < target) needs.push(`Lift the cap: ${c.reason}.`);
  const lowest = modules.filter((m) => m.level < target).map((m) => m.name);
  if (overall < rules.levelOverall[target - 1]) needs.push(`Raise the overall score from ${round(overall)} to ${rules.levelOverall[target - 1]}.`);
  for (const [dim, min] of Object.entries(rules.levelMins[target - 1] ?? {}) as [DimensionId, number][]) {
    const have = scores[dim];
    if ((have ?? -1) < min) needs.push(`${dimName(dim)}: ${have === null ? 'unknown' : round(have)} needs to reach ${min}.`);
  }
  if (target === 5 && history < 2) needs.push('Show at least two completed release refreshes at different commits.');
  if (lowest.length && target <= 3) needs.push(`Modules still below L${target}: ${lowest.join(', ')}.`);
  return needs;
}

const critFactor = { high: 1.5, medium: 1, low: 0.7 } as const;

function buildGaps(modules: ModuleAssessment[], inputs: ProjectInputs, ctx: AssessContext, rules: ScoringRules, dims: Assessment['dims']): Gap[] {
  const gaps: Gap[] = [];
  const total = modules.reduce((s, m) => s + Math.max(1, m.ncloc), 0) || 1;
  for (const m of modules) {
    const mi = inputs.modules[m.name];
    for (const id of dimIds) {
      if (id === 'agent') continue;
      const sc = m.scores[id];
      if (sc.score !== null && sc.score >= 60) continue;
      const weight = rules.weights[id] / 100;
      const share = Math.max(1, m.ncloc) / total;
      const priority = round((100 - (sc.score ?? 0)) * weight * (m.criticality ? critFactor[m.criticality] : 1) * (1 + share), 2);
      const g = gapText(id, m, mi, ctx);
      gaps.push({ id: `${m.name}:${id}`, module: m.name, dimension: id, kind: g.kind, title: g.title, why: g.why, priority });
    }
  }
  const agent = dims.find((d) => d.id === 'agent')!;
  if (agent.score < 60) {
    const p = inputs.project;
    gaps.push({
      id: 'project:agent', module: '(project)', dimension: 'agent', kind: 'process',
      title: p.agentsMd ? 'Agent instructions are thin' : 'No agent instructions file',
      why: [!p.agentsMd && 'AGENTS.md is missing', p.agentsMd && !p.agentsHasCommands && 'build and test commands are undocumented', !p.bmadBlock && 'no BMAD context block'].filter(Boolean).join('; ') + '. Run bmad-project-context with the adlcforge proposal.',
      priority: round((100 - agent.score) * (rules.weights.agent / 100) * 2, 2),
    });
  }
  return gaps.sort((a, b) => b.priority - a.priority);
}

function gapText(id: DimensionId, m: ModuleAssessment, mi: ModuleInputs, ctx: AssessContext): { kind: Gap['kind']; title: string; why: string } {
  const sc = m.scores[id];
  switch (id) {
    case 'verification':
      return { kind: 'engineering', title: sc.score === null ? `No coverage data for ${m.name}` : `Weak test safety net in ${m.name}`, why: sc.signal + ' Write characterization tests before agents change this module.' };
    case 'security': {
      const crit = openCriticalVulns(mi);
      if (crit > 0 && !m.criticality) return { kind: 'stakeholder', title: `Critical vulnerabilities in ${m.name} with no known business criticality`, why: 'Business criticality is unknown, so agent access stays read-only. ' + sc.signal };
      return { kind: 'engineering', title: crit > 0 ? `Fix open critical vulnerabilities in ${m.name}` : `Review security findings in ${m.name}`, why: sc.signal };
    }
    case 'legibility':
      return { kind: 'engineering', title: `Hard-to-read code in ${m.name}`, why: sc.signal };
    case 'documentation': {
      const conflicts = ctx.assumptions.filter((a) => a.module === m.name && a.status === 'conflict');
      if (conflicts.length) return { kind: 'stakeholder', title: `Sources disagree in ${m.name}`, why: `${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'} need a named stakeholder to decide. The platform will not choose.` };
      if ((mi.ruleCandidates ?? 0) > 0) return { kind: 'stakeholder', title: `${mi.ruleCandidates} behaviours in ${m.name} have no documented rule`, why: 'Code encodes limits, delays or thresholds that no document or ticket explains.' };
      return { kind: 'stakeholder', title: `Little functional documentation for ${m.name}`, why: sc.signal };
    }
    case 'intent':
      return { kind: 'process', title: `Work history for ${m.name} lacks intent`, why: sc.signal + ' Agents need well-scoped stories with acceptance criteria.' };
    default:
      return { kind: 'process', title: `Improve ${m.name}`, why: sc.signal };
  }
}
