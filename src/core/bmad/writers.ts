import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Assessment, Assumption, Question } from '../types';
import { LEVEL_NAMES } from '../types';
import { slug, nowIso } from '../util';
import type { BmadPaths } from './paths';

export const MARKER = 'generated-by: adlcforge';

export interface WriteResult { path: string; action: 'created' | 'updated' | 'unchanged' | 'skipped'; reason?: string }

export interface WriteCtx {
  root: string;
  paths: BmadPaths;
  commit: string;
  assessment: Assessment;
  assumptions: Assumption[];
  questions: Question[];
  approvedBy?: string;
}

function header(kind: string, ctx: WriteCtx, extra: Record<string, string> = {}): string {
  const lines = ['---', MARKER, `kind: ${kind}`, `source-commit: ${ctx.commit.slice(0, 12)}`, `generated-at: ${nowIso()}`, ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`), 'note: Do not edit by hand. Change the register in adlcforge and write again.', '---', ''];
  return lines.join('\n');
}

/** Write a file only inside the workspace, never over a file a human wrote, and only when content changed. */
export async function safeWrite(root: string, rel: string, content: string): Promise<WriteResult> {
  const abs = path.resolve(root, rel);
  const rootReal = await fs.realpath(root);
  if (!abs.startsWith(path.resolve(root) + path.sep)) return { path: rel, action: 'skipped', reason: 'outside the workspace' };
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const dirReal = await fs.realpath(path.dirname(abs));
  if (!(dirReal + path.sep).startsWith(rootReal + path.sep)) return { path: rel, action: 'skipped', reason: 'folder resolves outside the workspace' };
  let existing: string | undefined;
  try { existing = await fs.readFile(abs, 'utf8'); } catch { /* new file */ }
  if (existing !== undefined && !existing.includes(MARKER)) return { path: rel, action: 'skipped', reason: 'a file written by a person already exists here' };
  const strip = (s: string) => s.replace(/^generated-at: .*$/m, '');
  if (existing !== undefined && strip(existing) === strip(content)) return { path: rel, action: 'unchanged' };
  await fs.writeFile(abs, content);
  return { path: rel, action: existing === undefined ? 'created' : 'updated' };
}

async function hasGenerated(root: string, rel: string): Promise<boolean> {
  try { return (await fs.readFile(path.resolve(root, rel), 'utf8')).includes(MARKER); } catch { return false; }
}

const evidenceLine = (a: Assumption): string => a.evidence.map((e) => (e.kind === 'answer' ? `answer: ${e.ref}` : `${e.kind}: ${e.ref}`)).join('; ');

/** Layers 1-2 (analysis, planning): approved business rules only, one file per module. */
export async function writeKnowledgeBase(ctx: WriteCtx): Promise<WriteResult[]> {
  const results: WriteResult[] = [];
  const modules = Array.from(new Set(ctx.assumptions.map((a) => a.module))).sort();
  for (const m of modules) {
    const all = ctx.assumptions.filter((a) => a.module === m && !a.facet);
    const approved = all.filter((a) => a.status === 'approved');
    const held = all.length - approved.length;
    if (!approved.length) {
      // A rule that was approved earlier may have gone stale or been sent back. Never leave it standing as a fact.
      const rel = `${ctx.paths.projectKnowledge}/functional-kb/${slug(m)}.md`;
      if (await hasGenerated(ctx.root, rel)) {
        results.push(await safeWrite(ctx.root, rel, [header('functional-knowledge', ctx, { module: m, status: 'none-approved' }), `# ${m}: no approved business rules`, '', `No business rules are approved for this module right now (${held} item${held === 1 ? '' : 's'} not approved, deliberately not shown). Do not assume any undocumented behaviour is intentional.`, ''].join('\n')));
      }
      continue;
    }
    const body = [
      header('functional-knowledge', ctx, { module: m, status: 'approved' }),
      `# ${m}: approved business rules`, '',
      'Each rule below was confirmed by a named stakeholder and approved by an analyst. Treat them as facts. Anything not listed is not confirmed.', '',
      ...approved.flatMap((a) => [`## ${a.id}: ${a.statement}`, '', `- Confidence: ${a.confidence}`, `- Owner: ${a.owner}`, `- Approved by: ${a.approvedBy ?? 'unknown'} on ${(a.approvedAt ?? '').slice(0, 10)}`, `- Evidence: ${evidenceLine(a)}`, `- Review by: ${a.reviewBy}`, '']),
      held ? `${held} further item${held === 1 ? '' : 's'} for this module ${held === 1 ? 'is' : 'are'} not approved and deliberately not shown here.` : '', '',
    ].join('\n');
    results.push(await safeWrite(ctx.root, `${ctx.paths.projectKnowledge}/functional-kb/${slug(m)}.md`, body));
  }
  const open = ctx.assumptions.filter((a) => a.status === 'conflict');
  if (!open.length && (await hasGenerated(ctx.root, `${ctx.paths.projectKnowledge}/functional-kb/open-decisions.md`))) {
    results.push(await safeWrite(ctx.root, `${ctx.paths.projectKnowledge}/functional-kb/open-decisions.md`, [header('open-decisions', ctx), '# Open decisions', '', 'No unresolved conflicts between sources.', ''].join('\n')));
  }
  if (open.length) {
    const body = [
      header('open-decisions', ctx), '# Open decisions: sources disagree', '',
      'These are NOT facts. Each needs a named stakeholder to decide before anyone builds on it.', '',
      ...open.flatMap((a) => [`## ${a.id} (${a.module}): ${a.statement}`, '', `- Owner of the decision: ${a.owner}`, `- Evidence: ${evidenceLine(a)}`, '']),
    ].join('\n');
    results.push(await safeWrite(ctx.root, `${ctx.paths.projectKnowledge}/functional-kb/open-decisions.md`, body));
  }
  return results;
}

/** Layer 1 (analysis): the context maturity report. Deterministic scores, not stakeholder claims. */
export async function writeReport(ctx: WriteCtx): Promise<WriteResult> {
  const a = ctx.assessment;
  const body = [
    header('context-maturity-report', ctx),
    `# Context maturity: L${a.level} ${LEVEL_NAMES[a.level]}`, '',
    `Overall score ${a.overall} of 100 at commit ${a.commit.slice(0, 7)}.`, '',
    ...(a.caps.length ? ['## Caps', '', ...a.caps.map((c) => `- Capped at L${c.level}: ${c.reason}`), ''] : []),
    ...(a.nextLevelNeeds.length ? [`## To reach L${a.level + 1}`, '', ...a.nextLevelNeeds.map((n) => `- ${n}`), ''] : []),
    '## Dimensions', '', '| Dimension | Weight | Score | Confidence | Signal |', '| --- | --- | --- | --- | --- |',
    ...a.dims.map((d) => `| ${d.name} | ${d.weight}% | ${d.score} | ${d.confidence} | ${d.signal.replace(/\|/g, '/')} |`), '',
    '## Modules, lowest level first', '', '| Module | Level | Agent access | Weakest dimension |', '| --- | --- | --- | --- |',
    ...a.modules.map((m) => `| ${m.name} | L${m.level} ${LEVEL_NAMES[m.level]} | ${m.access} | ${a.dims.find((d) => d.id === m.weakest)!.name} |`), '',
    '## Top gaps', '', ...a.gaps.slice(0, 10).map((g, i) => `${i + 1}. **${g.module}**: ${g.title}. ${g.why}`), '',
  ].join('\n');
  return safeWrite(ctx.root, `${ctx.paths.projectKnowledge}/context-maturity/report.md`, body);
}

/** Layer 3 (solutioning): gaps as backlog candidates for bmad-create-epics-and-stories. */
export async function writeGapStories(ctx: WriteCtx): Promise<WriteResult> {
  const gaps = ctx.assessment.gaps.filter((g) => g.kind !== 'stakeholder');
  const low = ctx.assessment.modules.filter((m) => m.level <= 1).map((m) => m.name);
  const body = [
    header('gap-stories', ctx), '# Backlog candidates from the context assessment', '',
    'Candidates only. Review them with the Architect and Product Manager before they become epics and stories.', '',
    ...(low.length ? ['## Do first: characterization tests', '', `Modules at L0 or L1 (${low.join(', ')}) should get tests that pin down current behaviour before agents change them.`, ''] : []),
    ...gaps.flatMap((g, i) => [`## C-${String(i + 1).padStart(2, '0')}: ${g.title}`, '', `- Module: ${g.module}`, `- Dimension: ${g.dimension}`, `- Why: ${g.why}`, `- Done when: the ${g.dimension} score for ${g.module} is re-measured and no longer a gap.`, '']),
  ].join('\n');
  return safeWrite(ctx.root, `${ctx.paths.planningArtifacts}/adlcforge-gap-stories.md`, body);
}

/** Layer 4 (implementation): pre-flight note for one story. */
export async function writePreflight(ctx: WriteCtx, storyName: string, modules: { name: string; level: number; access: string; approved: Assumption[]; warnings: string[] }[]): Promise<WriteResult> {
  const body = [
    header('preflight', ctx, { story: storyName }), `# Pre-flight: ${storyName}`, '',
    ...modules.flatMap((m) => [`## ${m.name}: L${m.level} ${LEVEL_NAMES[m.level]}`, '', `- Agent access: ${m.access}`,
      ...(m.approved.length ? ['- Rules to respect:', ...m.approved.map((a) => `  - ${a.id}: ${a.statement}`)] : ['- No approved rules recorded for this module.']),
      ...m.warnings.map((w) => `- WARNING: ${w}`), '']),
  ].join('\n');
  return safeWrite(ctx.root, `${ctx.paths.implementationArtifacts}/adlcforge-preflight-${slug(storyName)}.md`, body);
}

export interface Delta { fromCommit?: string; toCommit: string; scoreChange: number; levelChanges: { module: string; from: number; to: number }[]; newlyStale: string[]; newConflicts: string[]; newQuestions: number }

/** Layer 5 (release and retro): what changed since the last refresh. */
export async function writeReleaseRefresh(ctx: WriteCtx, d: Delta): Promise<WriteResult> {
  const body = [
    header('release-refresh', ctx), `# Release refresh at ${d.toCommit.slice(0, 7)}`, '',
    `Overall score change: ${d.scoreChange >= 0 ? '+' : ''}${d.scoreChange}${d.fromCommit ? ` since ${d.fromCommit.slice(0, 7)}` : ''}.`, '',
    '## Level changes', '', ...(d.levelChanges.length ? d.levelChanges.map((c) => `- ${c.module}: L${c.from} to L${c.to}`) : ['- None.']), '',
    '## Assumptions that need attention', '', ...(d.newlyStale.length ? d.newlyStale.map((s) => `- Stale: ${s}`) : []), ...(d.newConflicts.length ? d.newConflicts.map((s) => `- Conflict: ${s}`) : []), ...(!d.newlyStale.length && !d.newConflicts.length ? ['- None.'] : []), '',
    d.newlyStale.length || d.newConflicts.length ? 'If a confirmed rule changed because the product changed, consider running bmad-correct-course. Otherwise re-confirm it in adlcforge.' : '', '',
    `${d.newQuestions} new question${d.newQuestions === 1 ? '' : 's'} generated.`, '',
  ].join('\n');
  return safeWrite(ctx.root, `${ctx.paths.implementationArtifacts}/adlcforge-release-refresh-${nowIso().slice(0, 10)}.md`, body);
}

/** Layer 0: candidate lines for the AGENTS.md block. Run bmad-project-context with this file as an extra source. */
export async function writeAgentsProposal(ctx: WriteCtx): Promise<WriteResult> {
  const approved = ctx.assumptions.filter((a) => a.status === 'approved' && !a.facet && a.confidence === 'confirmed');
  const readOnly = ctx.assessment.modules.filter((m) => m.level <= 1);
  const review = ctx.assessment.modules.filter((m) => m.level === 2);
  const body = [
    header('agents-proposal', ctx), '# Proposed lines for the agent instructions', '',
    'This is a proposal, not a change to AGENTS.md. Run the `bmad-project-context` skill and give it this file as an extra source. The skill verifies every claim and you approve each write.', '',
    '## Rules agents keep getting wrong (confirmed and approved)', '',
    ...(approved.length ? approved.map((a) => `- (${a.module}) ${a.statement} [${a.id}]`) : ['- None yet. Approve assumptions in adlcforge first.']), '',
    '## Where agents must not change code without a person', '',
    ...(readOnly.length ? readOnly.map((m) => `- ${m.name}: read-only analysis until its context improves (L${m.level}).`) : ['- None.']),
    ...review.map((m) => `- ${m.name}: changes need review (L${m.level}).`), '',
  ].join('\n');
  return safeWrite(ctx.root, '.adlcforge/proposals/agents-block.md', body);
}
