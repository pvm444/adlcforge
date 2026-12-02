import type { Assumption, Evidence, Question, QuestionOption } from './types';
import { lineHash, nowIso } from './util';

export function nextId(list: Assumption[]): string {
  const max = list.reduce((m, a) => Math.max(m, Number(/^A-(\d+)$/.exec(a.id)?.[1] ?? 0)), 0);
  return `A-${String(max + 1).padStart(3, '0')}`;
}

export function sourceLabel(evidence: Evidence[], answered: boolean): string {
  const kinds = new Set(evidence.map((e) => e.kind));
  const parts: string[] = [];
  if (kinds.has('code')) parts.push('Code');
  if (kinds.has('doc')) parts.push('Document');
  if (kinds.has('ticket')) parts.push('Ticket');
  if (answered || kinds.has('answer')) parts.push('stakeholder answer');
  return parts.length ? parts.join(' and ').replace(/^(\w)/, (c) => c.toUpperCase()) : 'Unknown';
}

/** Turn an answered question into a draft assumption. It stays pending review until an analyst approves it. */
export function assumptionFromAnswer(q: Question, opt: QuestionOption, detail: string | undefined, answeredBy: string, list: Assumption[], commit?: string): Assumption {
  const now = nowIso();
  const existing = q.assumptionId ? list.find((a) => a.id === q.assumptionId) : undefined;
  const evidence: Evidence[] = [...q.evidence.filter((e) => e.kind !== 'answer'), { kind: 'answer', ref: `${answeredBy}, ${now.slice(0, 10)}`, excerpt: detail?.slice(0, 300), at: now }];
  const base: Assumption = existing ?? {
    id: nextId(list), statement: '', confidence: 'unknown', status: 'open', module: q.module, owner: q.role, source: '', evidence: [],
    reviewBy: 'Next release', questionId: q.id, createdAt: now, updatedAt: now,
  };
  base.statement = opt.statement;
  base.confidence = opt.confidence;
  base.status = opt.reroute || opt.confidence === 'unknown' ? 'open' : 'pending_review';
  base.evidence = evidence;
  base.source = sourceLabel(evidence, true);
  base.note = opt.reroute ? 'Routed to another stakeholder; confidence stays unknown until answered.' : 'Waiting for analyst approval. Once approved it is added to the functional knowledge base.';
  base.facet = opt.facet;
  base.updatedAt = now;
  base.verifiedAtCommit = commit;
  base.approvedBy = undefined; base.approvedAt = undefined;
  return base;
}

export function approve(a: Assumption, approver: string): Assumption {
  if (a.status === 'approved') return a;
  if (a.status === 'conflict') throw new Error(`${a.id} is a conflict between sources. A named stakeholder must decide first.`);
  if (a.status === 'stale') throw new Error(`${a.id} is stale. Re-confirm it with the stakeholder before approving.`);
  if (a.confidence === 'unknown' || a.status === 'open') throw new Error(`${a.id} has no confirmed answer yet.`);
  return { ...a, status: 'approved', approvedBy: approver, approvedAt: nowIso(), updatedAt: nowIso(), note: 'Approved and included in the knowledge base.' };
}

export function askAgain(a: Assumption): Assumption {
  return { ...a, status: 'open', confidence: 'unknown', approvedBy: undefined, approvedAt: undefined, updatedAt: nowIso(), note: 'Sent back to the stakeholder for another answer.' };
}

export interface StaleChange { id: string; reason: string }

/**
 * Mark assumptions stale when the code they cite has changed since they were verified.
 * readFile returns the file's text, or undefined if the file no longer exists.
 */
export async function recheckStale(list: Assumption[], readFile: (path: string) => Promise<string | undefined>, commit?: string): Promise<{ list: Assumption[]; changes: StaleChange[] }> {
  const changes: StaleChange[] = [];
  const cache = new Map<string, string[] | undefined>();
  const out: Assumption[] = [];
  for (const a of list) {
    const code = a.evidence.filter((e) => e.kind === 'code' && e.path && e.snippetHash);
    if (!code.length || a.status === 'stale' || a.status === 'conflict' || a.status === 'open') { out.push(a); continue; }
    let reason = '';
    for (const e of code) {
      if (!cache.has(e.path!)) { const t = await readFile(e.path!); cache.set(e.path!, t === undefined ? undefined : t.split(/\r?\n/)); }
      const lines = cache.get(e.path!);
      if (!lines) { reason = `${e.path} no longer exists`; break; }
      if (!lines.some((l) => lineHash(l) === e.snippetHash)) { reason = `The code cited at ${e.ref} has changed`; break; }
    }
    if (reason) {
      changes.push({ id: a.id, reason });
      out.push({ ...a, status: 'stale', updatedAt: nowIso(), reviewBy: 'Overdue', note: `${reason}. Re-confirm before relying on it.` });
    } else out.push(commit ? { ...a, verifiedAtCommit: commit } : a);
  }
  return { list: out, changes };
}

export function approvedFor(list: Assumption[], module: string): Assumption[] {
  return list.filter((a) => a.module === module && a.status === 'approved');
}

export function metrics(assumptions: Assumption[], questions: Question[]) {
  const rules = assumptions;
  const answered = questions.filter((q) => q.status !== 'open').length;
  return {
    total: rules.length,
    approved: rules.filter((a) => a.status === 'approved').length,
    approvedShare: rules.length ? rules.filter((a) => a.status === 'approved').length / rules.length : 0,
    stale: rules.filter((a) => a.status === 'stale').length,
    conflicts: rules.filter((a) => a.status === 'conflict').length,
    answerRate: questions.length ? answered / questions.length : 0,
    openQuestions: questions.filter((q) => q.status === 'open').length,
  };
}
