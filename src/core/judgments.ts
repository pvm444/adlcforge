import type { RuleCandidate } from './candidates';
import { humanise } from './candidates';
import type { LlmClient } from './llm';
import { parseJsonLoose } from './llm';
import type { Assumption, Confidence, Evidence, UploadFinding } from './types';
import { lineHash, nowIso } from './util';

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** A quote counts only if it really appears in the source text. This is the guard against unsourced claims. */
export function quoteAppears(source: string, quote: string): boolean {
  const q = norm(quote).replace(/^["'“”]+|["'“”]+$/g, '');
  return q.length >= 8 && norm(source).includes(q);
}

const SYSTEM = 'You extract facts from business documents for a software team. Answer with JSON only. Quote the document exactly; never invent quotes. If unsure, say so with low confidence.';

export interface DocRule { rule: string; quote: string; confidence: Confidence }

export async function extractDocRules(llm: LlmClient, text: string): Promise<DocRule[]> {
  const chunks: string[] = [];
  for (let i = 0; i < Math.min(text.length, 36000); i += 12000) chunks.push(text.slice(i, i + 12000));
  const rules: DocRule[] = [];
  for (const chunk of chunks) {
    const reply = await llm.complete(SYSTEM, `List the concrete business rules, limits, schedules and thresholds stated in this document.\nReturn JSON: [{"rule": "one sentence", "quote": "exact words from the document, under 25 words", "confidence": "confirmed|likely|unknown"}]\n\nDocument:\n${chunk}`);
    const parsed = parseJsonLoose<DocRule[]>(reply);
    if (!Array.isArray(parsed)) continue;
    for (const r of parsed) {
      if (!r || typeof r.rule !== 'string' || typeof r.quote !== 'string') continue;
      if (!quoteAppears(chunk, r.quote)) continue; // drop anything the document does not literally say
      rules.push({ rule: r.rule.slice(0, 300), quote: r.quote.slice(0, 300), confidence: (['confirmed', 'likely', 'unknown'] as const).includes(r.confidence) ? r.confidence : 'likely' });
    }
  }
  return rules;
}

export interface ConflictJudgment { ruleIndex: number; candidateId: string; verdict: 'agrees' | 'conflicts'; why: string }

export async function compareRulesToCode(llm: LlmClient, rules: DocRule[], candidates: RuleCandidate[]): Promise<ConflictJudgment[]> {
  if (!rules.length || !candidates.length) return [];
  const reply = await llm.complete(SYSTEM, `Below are rules from a document and constants found in code. For each rule that clearly concerns one of the constants, say whether the document and the code agree or conflict. Skip rules with no clear match.\nReturn JSON: [{"ruleIndex": 0, "candidateId": "...", "verdict": "agrees|conflicts", "why": "one sentence"}]\n\nDocument rules:\n${rules.map((r, i) => `${i}: ${r.rule}`).join('\n')}\n\nCode constants:\n${candidates.map((c) => `${c.id}: ${humanise(c)}`).join('\n')}`);
  const parsed = parseJsonLoose<ConflictJudgment[]>(reply);
  if (!Array.isArray(parsed)) return [];
  const ids = new Set(candidates.map((c) => c.id));
  return parsed.filter((j) => j && Number.isInteger(j.ruleIndex) && j.ruleIndex >= 0 && j.ruleIndex < rules.length && ids.has(j.candidateId) && (j.verdict === 'agrees' || j.verdict === 'conflicts') && typeof j.why === 'string');
}

export interface UploadAnalysis { findings: UploadFinding[]; conflicts: Omit<Assumption, 'id'>[] }

/** Read an uploaded document against the code: extract rules, flag disagreements, never choose a side. */
export async function analyseDocument(llm: LlmClient, docName: string, text: string, modules: string[], candidates: RuleCandidate[]): Promise<UploadAnalysis> {
  const rules = await extractDocRules(llm, text);
  const mine = candidates.filter((c) => modules.includes(c.module));
  const judgments = await compareRulesToCode(llm, rules, mine);
  const findings: UploadFinding[] = []; const conflicts: UploadAnalysis['conflicts'] = [];
  const module0 = modules[0] ?? '(unassigned)';
  const judged = new Set<number>();
  const now = nowIso();
  for (const j of judgments) {
    judged.add(j.ruleIndex);
    const r = rules[j.ruleIndex]; const c = mine.find((x) => x.id === j.candidateId)!;
    const docEv: Evidence = { kind: 'doc', ref: docName, excerpt: r.quote };
    if (j.verdict === 'conflicts') {
      findings.push({ kind: 'conflict', module: c.module, text: `${docName} says: ${r.rule} Code: ${humanise(c)}. ${j.why}`, confidence: r.confidence, evidence: [docEv, ...c.evidence] });
      conflicts.push({ statement: r.rule, confidence: 'unknown', status: 'conflict', module: c.module, owner: 'Product Owner', source: 'Doc and code disagree', evidence: [docEv, ...c.evidence], reviewBy: 'Before next story', note: 'The sources disagree. A named stakeholder must decide which is correct; the platform will not choose.', createdAt: now, updatedAt: now });
    } else findings.push({ kind: 'rule', module: c.module, text: `${r.rule} (matches ${humanise(c)})`, confidence: r.confidence, evidence: [docEv, ...c.evidence] });
  }
  rules.forEach((r, i) => { if (!judged.has(i)) findings.push({ kind: 'rule', module: module0, text: r.rule, confidence: r.confidence, evidence: [{ kind: 'doc', ref: docName, excerpt: r.quote }] }); });
  return { findings, conflicts };
}

export interface AcJudgment { key: string; hasAcceptanceCriteria: boolean; confidence: Confidence; why: string }

/** Optional model refinement of the keyword heuristic for acceptance criteria. */
export async function judgeAcceptanceCriteria(llm: LlmClient, issues: { key: string; summary: string; description: string }[]): Promise<AcJudgment[]> {
  const batch = issues.slice(0, 20);
  if (!batch.length) return [];
  const reply = await llm.complete(SYSTEM, `For each Jira story, decide whether it states testable acceptance criteria (not just a description).\nReturn JSON: [{"key": "PAY-1", "hasAcceptanceCriteria": true, "confidence": "confirmed|likely|unknown", "why": "short reason"}]\n\n${batch.map((i) => `${i.key}: ${i.summary}\n${i.description.slice(0, 1200)}`).join('\n---\n')}`);
  const parsed = parseJsonLoose<AcJudgment[]>(reply);
  const keys = new Set(batch.map((b) => b.key));
  return Array.isArray(parsed) ? parsed.filter((p) => p && keys.has(p.key) && typeof p.hasAcceptanceCriteria === 'boolean') : [];
}

export { lineHash };
