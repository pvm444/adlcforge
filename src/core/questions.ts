import { assumptionFromAnswer, nextId } from './assumptions';
import { humanise, type RuleCandidate } from './candidates';
import type { Assessment, Assumption, ModuleConfig, Question, QuestionOption } from './types';
import { nowIso, sha256 } from './util';

const DEFAULT_ROLE = 'Product Owner';
const roleFor = (m: ModuleConfig | undefined, i = 0): string => m?.stakeholders?.[i] ?? m?.stakeholders?.[0] ?? DEFAULT_ROLE;
const qid = (fp: string): string => 'Q-' + sha256(fp).slice(0, 8);

function ruleOptions(module: string, c: RuleCandidate): QuestionOption[] {
  const what = humanise(c);
  const where = `${module} (${c.path})`;
  return [
    { id: 'rule', text: 'A business or contractual rule', statement: `In ${where}, ${what} reflects a business or contractual rule.`, confidence: 'confirmed',
      effects: [`Functional docs: adds the rule to the ${module} module`, 'Agent context: the value is marked protected', `Score: documentation for ${module} rises`] },
    { id: 'workaround', text: 'A temporary workaround', statement: `In ${where}, ${what} reflects a temporary workaround that may change.`, confidence: 'likely',
      effects: ['Functional docs: records the workaround and its owner', 'Follow-up: ask engineering whether it can be replaced', 'Score: partial credit until confirmed'] },
    { id: 'legacy', text: 'Legacy behavior that is no longer needed', statement: `In ${where}, ${what} reflects legacy behavior that may be removed.`, confidence: 'likely',
      effects: ['Follow-up: confirm no downstream system depends on it', 'Agent context: unchanged until confirmed', 'Score: partial credit until confirmed'] },
    { id: 'unsure', text: 'I am not sure. Ask someone else', statement: `The reason for ${what} in ${where} is unknown.`, confidence: 'unknown', reroute: true,
      effects: ['The question is routed to another stakeholder', 'Confidence stays unknown', 'Score: no credit until answered'] },
  ];
}

export interface GenerateArgs {
  assessment: Assessment;
  modules: ModuleConfig[];
  candidates: RuleCandidate[];
  assumptions: Assumption[];
  existing: Question[];
  uploadedDocsByModule: Record<string, number>;
  perModuleLimit?: number;
}

/** Create questions only for what a scan cannot answer: why a constant is what it is, how critical a module is, where the truth lives. */
export function generateQuestions(a: GenerateArgs): Question[] {
  const out: Question[] = [];
  const have = new Set(a.existing.map((q) => q.fingerprint));
  const citedRefs = new Set(a.assumptions.flatMap((x) => x.evidence.filter((e) => e.kind === 'code').map((e) => e.ref)));
  const now = nowIso();
  const limit = a.perModuleLimit ?? 5;
  const counts = new Map<string, number>();
  const add = (q: Omit<Question, 'id' | 'status' | 'createdAt'>) => {
    if (have.has(q.fingerprint)) return;
    if ((counts.get(q.module) ?? 0) >= limit) return;
    counts.set(q.module, (counts.get(q.module) ?? 0) + 1);
    have.add(q.fingerprint);
    out.push({ ...q, id: qid(q.fingerprint), status: 'open', createdAt: now });
  };
  const order = [...a.assessment.modules].sort((x, y) => x.level - y.level);

  for (const m of order) {
    const cfg = a.modules.find((x) => x.name === m.name);
    const mi = m.scores;
    // Criticality: only when risk makes it matter and nobody has said.
    if (!m.criticality && m.caps.some((c) => /vulnerab/.test(c.reason))) {
      add({
        module: m.name, role: roleFor(cfg), kind: 'criticality', fingerprint: `crit:${m.name}`,
        prompt: `How critical is the ${m.name} module to the business? It has unresolved critical vulnerabilities, and agent access stays read-only until this is known.`,
        evidence: [{ kind: 'note', ref: m.caps.find((c) => /vulnerab/.test(c.reason))!.reason }],
        options: (['high', 'medium', 'low'] as const).map((v) => ({ id: v, text: `${v[0].toUpperCase()}${v.slice(1)} criticality`, statement: `The ${m.name} module has ${v} business criticality.`, confidence: 'confirmed' as const, facet: { key: 'criticality' as const, value: v },
          effects: [`Agent access for ${m.name} is set using ${v} criticality`, 'Gap priority is re-weighted', 'Score: unchanged until approved'] }))
          .concat([{ id: 'unsure', text: 'I am not sure. Ask someone else', statement: `The business criticality of ${m.name} is unknown.`, confidence: 'unknown' as const, reroute: true, effects: ['The question is routed to another stakeholder', 'Agent access stays read-only'] } as any]),
      });
    }
    // Source of truth: no documents at all.
    if (!(a.uploadedDocsByModule[m.name] > 0) && (mi.documentation.score ?? 0) < 25) {
      add({
        module: m.name, role: roleFor(cfg), kind: 'source-of-truth', fingerprint: `sot:${m.name}`,
        prompt: `No functional document is registered for ${m.name}. Where is its behaviour described?`,
        evidence: [{ kind: 'note', ref: `No uploaded or in-repo documentation for ${m.name}` }],
        options: [
          { id: 'doc', text: 'A document exists. I will upload it', statement: `A functional document for ${m.name} exists and is being supplied.`, confidence: 'likely', effects: ['Follow-up: upload the document in the upload hub', 'Score: partial credit until it is parsed'] },
          { id: 'code', text: 'No document exists. The code is the source of truth', statement: `For ${m.name}, the code is the only source of truth for behaviour.`, confidence: 'confirmed', effects: ['Functional docs: marks the module as code-only', 'Gap: interviews become the main way to capture rules'] },
          { id: 'unsure', text: 'I am not sure. Ask someone else', statement: `The source of truth for ${m.name} is unknown.`, confidence: 'unknown', reroute: true, effects: ['The question is routed to another stakeholder'] },
        ],
      });
    }
  }
  // Rule candidates, lowest level modules first.
  for (const m of order) {
    const cfg = a.modules.find((x) => x.name === m.name);
    for (const c of a.candidates.filter((x) => x.module === m.name)) {
      if (c.evidence.every((e) => citedRefs.has(e.ref))) continue;
      add({
        module: m.name, role: roleFor(cfg), kind: 'rule', fingerprint: `rule:${c.id}`,
        prompt: `${c.path} line ${c.line} sets ${humanise(c)}. What is this?`,
        evidence: [...c.evidence, { kind: 'note', ref: 'excerpt', excerpt: c.excerpt }],
        options: ruleOptions(m.name, c),
      });
    }
  }
  return out;
}

/** Build the question for a doc-versus-code conflict assumption. */
export function questionForConflict(a: Assumption, modules: ModuleConfig[], existing: Question[]): Question | undefined {
  const fp = `conf:${a.id}`;
  if (existing.some((q) => q.fingerprint === fp)) return undefined;
  const cfg = modules.find((m) => m.name === a.module);
  return {
    id: qid(fp), module: a.module, role: roleFor(cfg), kind: 'conflict', fingerprint: fp,
    prompt: `Two sources disagree in ${a.module}: ${a.statement} Which is correct?`,
    evidence: a.evidence, assumptionId: a.id, status: 'open', createdAt: nowIso(),
    options: [
      { id: 'doc', text: 'The document is correct', statement: `In ${a.module}, the document is correct and the code is wrong: ${a.statement}`, confidence: 'confirmed', effects: ['Follow-up: raise a defect for the code', 'Functional docs: the document stays the source'] },
      { id: 'code', text: 'The code is correct', statement: `In ${a.module}, the code is correct and the document is out of date: ${a.statement}`, confidence: 'confirmed', effects: ['Follow-up: update the document', 'Functional docs: records the code behaviour'] },
      { id: 'both', text: 'Both are out of date', statement: `In ${a.module}, neither the document nor the code is right for: ${a.statement}`, confidence: 'likely', effects: ['Follow-up: a new rule must be written down'] },
      { id: 'unsure', text: 'I am not sure. Ask someone else', statement: a.statement, confidence: 'unknown', reroute: true, effects: ['The question is routed to another stakeholder'] },
    ],
  };
}

export interface AnswerResult { question: Question; assumption: Assumption; assumptions: Assumption[] }

export function answerQuestion(q: Question, optionId: string, detail: string | undefined, answeredBy: string, assumptions: Assumption[], commit?: string): AnswerResult {
  const opt = q.options.find((o) => o.id === optionId);
  if (!opt) throw new Error(`Question ${q.id} has no option "${optionId}".`);
  const next = [...assumptions];
  const asm = assumptionFromAnswer(q, opt, detail, answeredBy, next, commit);
  const idx = next.findIndex((a) => a.id === asm.id);
  if (idx >= 0) next[idx] = asm; else next.push(asm);
  const question: Question = { ...q, status: opt.reroute ? 'rerouted' : 'answered', assumptionId: asm.id, answer: { optionId, detail, answeredBy, answeredAt: nowIso() } };
  return { question, assumption: asm, assumptions: next };
}

export { nextId };

/** Send a routed question to another role so it can be answered again. */
export function reassign(q: Question, role: string): Question {
  return { ...q, role, status: 'open', answer: undefined };
}
