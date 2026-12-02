import type { Assumption, DimensionScore, ModuleInputs, ProjectInputs } from '../types';
import { clamp, round } from '../util';

const unknown = (signal: string): DimensionScore => ({ score: null, confidence: 'unknown', signal });

export function verification(m: ModuleInputs): DimensionScore {
  if (m.coveragePct === undefined) return unknown(`No coverage data. ${m.testFiles} test files for ${m.sourceFiles} source files.`);
  const cov = Math.min(100, m.coveragePct * 1.25); // 80% line coverage earns the full coverage score
  const ratio = m.sourceFiles > 0 ? Math.min(100, (m.testFiles / m.sourceFiles) * 200) : 0;
  const score = clamp(0.75 * cov + 0.25 * ratio);
  return { score: round(score), confidence: 'confirmed', signal: `Line coverage ${round(m.coveragePct, 1)}%; ${m.testFiles} test files for ${m.sourceFiles} source files.` };
}

export function openCriticalVulns(m: ModuleInputs): number { return (m.vulns?.blocker ?? 0) + (m.vulns?.critical ?? 0); }

export function security(m: ModuleInputs): DimensionScore {
  if (!m.vulns && m.hotspotsToReview === undefined) return unknown('No Sonar security data.');
  const v = m.vulns ?? { blocker: 0, critical: 0, major: 0, minor: 0, info: 0 };
  const vulnPenalty = Math.min(100, 30 * v.blocker + 20 * v.critical + 6 * v.major + 2 * v.minor);
  const hotspotPenalty = Math.min(20, 2 * (m.hotspotsToReview ?? 0));
  const kloc = Math.max(1, (m.ncloc ?? 0) / 1000);
  const bugPenalty = Math.min(15, ((m.bugs ?? 0) / kloc) * 5);
  const score = clamp(100 - vulnPenalty - hotspotPenalty - bugPenalty);
  const crit = openCriticalVulns(m);
  const parts: string[] = [];
  if (crit) parts.push(`${crit} critical or blocker vulnerabilities open`);
  if (v.major) parts.push(`${v.major} major`);
  if (m.hotspotsToReview) parts.push(`${m.hotspotsToReview} hotspots to review`);
  if (m.bugs) parts.push(`${m.bugs} bugs`);
  return { score: round(score), confidence: 'confirmed', signal: parts.length ? parts.join('; ') + '.' : 'No open vulnerabilities or hotspots reported.' };
}

export function legibility(m: ModuleInputs): DimensionScore {
  const parts: { w: number; s: number; text: string }[] = [];
  const kloc = Math.max(0.05, (m.ncloc ?? 0) / 1000);
  if (m.duplicationPct !== undefined) parts.push({ w: 0.4, s: 100 - Math.min(100, m.duplicationPct * 5), text: `duplication ${round(m.duplicationPct, 1)}%` });
  if (m.codeSmells !== undefined && m.ncloc) parts.push({ w: 0.3, s: 100 - Math.min(100, (m.codeSmells / kloc) * 2), text: `${round(m.codeSmells / kloc, 1)} smells per 1k lines` });
  if (m.cognitiveComplexity !== undefined && m.ncloc) parts.push({ w: 0.3, s: clamp((100 * (300 - m.cognitiveComplexity / kloc)) / 220), text: `${round(m.cognitiveComplexity / kloc)} cognitive complexity per 1k lines` });
  if (!parts.length) return unknown('No maintainability data from Sonar.');
  const wsum = parts.reduce((a, p) => a + p.w, 0);
  const score = parts.reduce((a, p) => a + p.s * p.w, 0) / wsum;
  return { score: round(clamp(score)), confidence: 'confirmed', signal: parts.map((p) => p.text).join('; ') + '.' };
}

export interface DocCtx { assumptions: Assumption[]; ruleCandidates: number; moduleDocs: number }

export function documentation(m: ModuleInputs, ctx: DocCtx): DimensionScore {
  const docs = m.uploadedDocs + ctx.moduleDocs;
  const presence = docs === 0 ? 0 : docs === 1 ? 25 : docs <= 3 ? 40 : 50;
  const rules = ctx.assumptions.filter((a) => !a.facet);
  let credits = 0;
  for (const a of rules) {
    if (a.status === 'approved' || (a.confidence === 'confirmed' && a.status !== 'stale' && a.status !== 'conflict')) credits += a.confidence === 'likely' ? 0.5 : a.confidence === 'unknown' ? 0 : 1;
    else if (a.confidence === 'likely' && a.status !== 'stale' && a.status !== 'conflict') credits += 0.5;
  }
  const total = Math.max(ctx.ruleCandidates + rules.length, 0);
  const rulePart = total === 0 ? (docs > 0 ? 50 : 0) : 50 * Math.min(1, credits / total);
  const conflicts = rules.filter((a) => a.status === 'conflict').length;
  const stale = rules.filter((a) => a.status === 'stale').length;
  const penalty = Math.min(30, conflicts * 15) + Math.min(15, stale * 5);
  const score = clamp(presence + rulePart - penalty);
  const parts = [`${docs} document${docs === 1 ? '' : 's'}`];
  if (ctx.ruleCandidates) parts.push(`${ctx.ruleCandidates} undocumented behaviours`);
  if (conflicts) parts.push(`${conflicts} conflict${conflicts === 1 ? '' : 's'}`);
  if (stale) parts.push(`${stale} stale`);
  const approved = rules.filter((a) => a.status === 'approved').length;
  return { score: round(score), confidence: approved >= Math.max(1, total / 2) ? 'confirmed' : 'likely', signal: parts.join('; ') + '.' };
}

export function intent(m: ModuleInputs, jiraConfigured: boolean): DimensionScore {
  if (!jiraConfigured) return unknown('Jira is not connected.');
  const parts: { w: number; s: number }[] = [];
  const j = m.jira;
  const text: string[] = [];
  if (j && j.issues > 0) {
    parts.push({ w: 0.35, s: j.withAcceptanceCriteria / j.issues });
    parts.push({ w: 0.15, s: j.withDescription / j.issues });
    parts.push({ w: 0.25, s: j.linkedToCommits / j.issues });
    text.push(`${j.withAcceptanceCriteria} of ${j.issues} stories have acceptance criteria`, `${j.linkedToCommits} linked to commits`);
  }
  if (m.commitsTotal) {
    parts.push({ w: 0.25, s: (m.commitsWithIssueKey ?? 0) / m.commitsTotal });
    text.push(`${m.commitsWithIssueKey ?? 0} of ${m.commitsTotal} commits cite an issue`);
  }
  if (!parts.length) return { score: 0, confidence: 'likely', signal: 'No Jira stories or commits are linked to this module.' };
  const wsum = parts.reduce((a, p) => a + p.w, 0);
  const score = (100 * parts.reduce((a, p) => a + p.s * p.w, 0)) / wsum;
  return { score: round(score), confidence: 'likely', signal: text.join('; ') + '.' };
}

export function agentContext(m: ModuleInputs, p: ProjectInputs['project']): DimensionScore {
  let score = 0;
  const have: string[] = []; const missing: string[] = [];
  const add = (ok: boolean, pts: number, label: string) => { if (ok) { score += pts; have.push(label); } else missing.push(label); };
  add(p.agentsMd, 35, 'AGENTS.md');
  add(p.agentsHasCommands, 20, 'build and test commands');
  add(p.bmadBlock, 15, 'BMAD context block');
  add(p.projectContextFile, 10, 'project context file');
  add(m.moduleDocFiles > 0, 20, 'module-level notes');
  return { score, confidence: 'confirmed', signal: missing.length ? `Missing: ${missing.join(', ')}.` : 'Agent instructions, commands and module notes are present.' };
}
