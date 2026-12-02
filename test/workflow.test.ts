import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { approve, askAgain, metrics, recheckStale } from '../src/core/assumptions';
import { generateQuestions, answerQuestion, questionForConflict, reassign } from '../src/core/questions';
import { buildPack, importAnswers, packToHtml, validateAnswerFile } from '../src/core/pack';
import { scanFile } from '../src/core/candidates';
import { assess } from '../src/core/scoring/engine';
import { analyseDocument, extractDocRules, quoteAppears } from '../src/core/judgments';
import { endpointClient, parseJsonLoose, redactingClient, type LlmClient } from '../src/core/llm';
import { addUpload, analyseUpload, docsByModule } from '../src/core/uploads';
import { Store } from '../src/core/store';
import type { Assumption, ProjectConfig, ProjectInputs } from '../src/core/types';
import { json, mockServer, tmpDir, write } from './helpers';

const config: ProjectConfig = { version: 1, projectName: 'Payments', modules: [{ name: 'billing', paths: ['src/billing'], stakeholders: ['Finance Operations Owner', 'Product Owner'] }, { name: 'auth', paths: ['src/auth'] }], jira: { deployment: 'cloud', baseUrl: 'x', projectKeys: ['P'] } };
const mi = (o: any = {}) => ({ testFiles: 2, sourceFiles: 10, moduleDocFiles: 0, uploadedDocs: 0, ncloc: 1000, coveragePct: 30, vulns: { blocker: 0, critical: 0, major: 0, minor: 0, info: 0 }, hotspotsToReview: 0, ...o });
const inputs = (): ProjectInputs => ({ commit: 'c1', syncedAt: '', modules: { billing: mi({ ruleCandidates: 1 }), auth: mi({ vulns: { blocker: 0, critical: 2, major: 0, minor: 0, info: 0 } }) }, project: { agentsMd: false, agentsHasCommands: false, bmadBlock: false, projectContextFile: false }, sources: [] });
const retry = scanFile('billing', 'src/billing/retry.py', 'MAX_ATTEMPTS = 3\nRETRY_DELAY_HOURS = 6\n');

test('questions come from code evidence, criticality risk and missing docs, once, and never when already cited', () => {
  const a = assess(inputs(), { config, assumptions: [], questions: [], history: 0 });
  const qs = generateQuestions({ assessment: a, modules: config.modules, candidates: retry, assumptions: [], existing: [], uploadedDocsByModule: {} });
  const kinds = qs.map((q) => q.kind).sort();
  assert.deepEqual(kinds, ['criticality', 'rule', 'source-of-truth', 'source-of-truth']);
  const rule = qs.find((q) => q.kind === 'rule')!;
  assert.equal(rule.role, 'Finance Operations Owner');
  assert.match(rule.prompt, /MAX_ATTEMPTS = 3, RETRY_DELAY_HOURS = 6/);
  assert.equal(rule.evidence[0].line, 1);
  assert.equal(rule.options.length, 4);
  // regenerating adds nothing
  assert.equal(generateQuestions({ assessment: a, modules: config.modules, candidates: retry, assumptions: [], existing: qs, uploadedDocsByModule: {} }).length, 0);
});

test('answer -> pending assumption -> analyst approval -> credit in documentation score', () => {
  const a0 = assess(inputs(), { config, assumptions: [], questions: [], history: 0 });
  const qs = generateQuestions({ assessment: a0, modules: config.modules, candidates: retry, assumptions: [], existing: [], uploadedDocsByModule: {} });
  const q = qs.find((x) => x.kind === 'rule')!;
  const r = answerQuestion(q, 'rule', 'Contract clause 4.2', 'Finance Operations Owner', [], 'c1');
  assert.equal(r.assumption.id, 'A-001');
  assert.equal(r.assumption.status, 'pending_review');
  assert.equal(r.assumption.confidence, 'confirmed');
  assert.ok(r.assumption.evidence.some((e) => e.kind === 'answer' && /Contract clause/.test(e.excerpt ?? '')));
  const ok = approve(r.assumption, 'Mary Analyst');
  assert.equal(ok.status, 'approved'); assert.equal(ok.approvedBy, 'Mary Analyst');
  const before = assess(inputs(), { config, assumptions: [], questions: [], history: 0 }).modules.find((m) => m.name === 'billing')!.scores.documentation.score!;
  const after = assess(inputs(), { config, assumptions: [ok], questions: [], history: 0 }).modules.find((m) => m.name === 'billing')!.scores.documentation.score!;
  assert.ok(after > before, `${before} -> ${after}`);
});

test('likely answers get partial credit, unknown answers none and are rerouted', () => {
  const q = generateQuestions({ assessment: assess(inputs(), { config, assumptions: [], questions: [], history: 0 }), modules: config.modules, candidates: retry, assumptions: [], existing: [], uploadedDocsByModule: {} }).find((x) => x.kind === 'rule')!;
  const likely = answerQuestion(q, 'workaround', undefined, 'FO', []);
  assert.equal(likely.assumption.confidence, 'likely');
  const unsure = answerQuestion(q, 'unsure', undefined, 'FO', []);
  assert.equal(unsure.question.status, 'rerouted'); assert.equal(unsure.assumption.status, 'open');
  assert.throws(() => approve(unsure.assumption, 'x'), /no confirmed answer/);
  const again = reassign(unsure.question, 'Product Owner');
  assert.equal(again.status, 'open'); assert.equal(again.role, 'Product Owner');
  const second = answerQuestion(again, 'rule', undefined, 'PO', unsure.assumptions);
  assert.equal(second.assumption.id, unsure.assumption.id); // same assumption is updated, not duplicated
  assert.equal(second.assumptions.length, 1);
});

test('approval is refused for conflicts and stale items; ask again clears approval', () => {
  const base: Assumption = { id: 'A-9', statement: 's', confidence: 'confirmed', status: 'conflict', module: 'billing', owner: 'x', source: '', evidence: [], reviewBy: '', createdAt: '', updatedAt: '' };
  assert.throws(() => approve(base, 'm'), /conflict/);
  assert.throws(() => approve({ ...base, status: 'stale' }, 'm'), /stale/);
  const approved = approve({ ...base, status: 'pending_review' }, 'm');
  assert.equal(askAgain(approved).status, 'open');
});

test('stale detection: changed or missing code marks confirmed assumptions stale', async () => {
  const [c] = retry;
  const a: Assumption = { id: 'A-1', statement: 'retry', confidence: 'confirmed', status: 'approved', module: 'billing', owner: 'x', source: '', evidence: c.evidence, reviewBy: '', createdAt: '', updatedAt: '' };
  const same = await recheckStale([a], async () => 'MAX_ATTEMPTS = 3\nRETRY_DELAY_HOURS = 6\n');
  assert.equal(same.changes.length, 0);
  const moved = await recheckStale([a], async () => '# header\n\nMAX_ATTEMPTS = 3\n');
  assert.equal(moved.changes.length, 0); // line moved but still present
  const changed = await recheckStale([a], async () => 'MAX_ATTEMPTS = 5\n');
  assert.equal(changed.list[0].status, 'stale'); assert.match(changed.changes[0].reason, /changed/);
  const gone = await recheckStale([a], async () => undefined);
  assert.match(gone.changes[0].reason, /no longer exists/);
  const m = metrics(changed.list, []);
  assert.equal(m.stale, 1);
});

test('question pack: role-filtered, offline HTML, answers round-trip, bad input is reported', () => {
  const a0 = assess(inputs(), { config, assumptions: [], questions: [], history: 0 });
  const qs = generateQuestions({ assessment: a0, modules: config.modules, candidates: retry, assumptions: [], existing: [], uploadedDocsByModule: {} });
  const pack = buildPack(qs, 'Payments', 'Finance Operations Owner');
  assert.ok(pack.questions.length >= 1 && pack.questions.every((q) => q.role === 'Finance Operations Owner'));
  assert.ok(pack.questions.every((q) => q.options.every((o) => !('statement' in o)))); // internal wording is not leaked
  const html = packToHtml(pack);
  assert.match(html, /Download my answers/); assert.doesNotMatch(html, /<script src=/);
  const ruleQ = pack.questions.find((q) => /MAX_ATTEMPTS/.test(q.prompt))!;
  const file = validateAnswerFile({ version: 1, packId: pack.packId, answeredBy: ' Ana ', answers: [{ questionId: ruleQ.id, optionId: 'rule', detail: 'x' }, { questionId: 'Q-nope', optionId: 'rule' }, { questionId: ruleQ.id, optionId: 'bogus' }] });
  const r = importAnswers(file, qs, []);
  assert.equal(r.applied, 1); assert.equal(r.errors.length, 1); assert.equal(r.skipped.length, 1);
  assert.equal(r.assumptions[0].status, 'pending_review');
  const again = importAnswers(file, r.questions, r.assumptions);
  assert.equal(again.applied, 0); assert.equal(again.skipped.length, 2);
  assert.throws(() => validateAnswerFile({ version: 2 }), /answers file/);
  assert.throws(() => validateAnswerFile({ version: 1, packId: 'p', answeredBy: ' ', answers: [] }), /who answered/);
  assert.doesNotMatch(packToHtml({ ...pack, project: '</title><script>alert(1)</script>' }), /<script>alert\(1\)/);
});

test('conflict assumptions produce a decision question for a named role', () => {
  const a: Assumption = { id: 'A-23', statement: 'Totals are rounded per invoice.', confidence: 'unknown', status: 'conflict', module: 'billing', owner: 'PO', source: 'Doc and code disagree', evidence: [], reviewBy: '', createdAt: '', updatedAt: '' };
  const q = questionForConflict(a, config.modules, [])!;
  assert.equal(q.kind, 'conflict'); assert.equal(q.assumptionId, 'A-23');
  assert.equal(questionForConflict(a, config.modules, [q]), undefined);
  const r = answerQuestion(q, 'code', undefined, 'PO', [a]);
  assert.equal(r.assumptions.length, 1); assert.equal(r.assumption.status, 'pending_review');
});

const fake = (replies: string[]): LlmClient & { calls: string[] } => { const calls: string[] = []; let i = 0; return { calls, async complete(_s, u) { calls.push(u); return replies[Math.min(i++, replies.length - 1)]; } }; };

test('document analysis: quotes must appear in the document; conflicts never pick a side', async () => {
  const text = 'Refunds: failed charges are retried 5 times every 12 hours.\nThe daily refund limit is 500 euros.';
  assert.equal(quoteAppears(text, 'retried 5 times every 12 hours'), true);
  assert.equal(quoteAppears(text, 'invented sentence about unicorns'), false);
  const llm = fake([
    '```json\n[{"rule":"Failed charges retry 5 times every 12 hours","quote":"retried 5 times every 12 hours","confidence":"confirmed"},{"rule":"Made up","quote":"the moon is made of cheese","confidence":"confirmed"}]\n```',
    '[{"ruleIndex":0,"candidateId":"billing:src/billing/retry.py:1","verdict":"conflicts","why":"Code retries 3 times every 6 hours."},{"ruleIndex":9,"candidateId":"x","verdict":"agrees","why":"bad"}]',
  ]);
  assert.deepEqual((await extractDocRules(fake([llm === null ? '' : '[{"rule":"x","quote":"short","confidence":"likely"}]']), text)).length, 0);
  const res = await analyseDocument(llm, 'billing-rules.docx', text, ['billing'], retry);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].kind, 'conflict');
  assert.equal(res.conflicts[0].status, 'conflict'); assert.equal(res.conflicts[0].confidence, 'unknown');
  assert.ok(res.conflicts[0].evidence.some((e) => e.kind === 'doc') && res.conflicts[0].evidence.some((e) => e.kind === 'code'));
});

test('upload hub: dedupes by hash, parses, tags modules, analyses with a model', async () => {
  const root = await tmpDir('adlcforge-up-');
  const store = new Store(root); await store.ensureLayout();
  await write(root, 'in/rules.md', 'Failed charges are retried 5 times every 12 hours.\n');
  const u1 = await addUpload(store, root + '/in/rules.md', { supplier: 'Finance Ops', modules: ['billing'] });
  const u2 = await addUpload(store, root + '/in/rules.md', { supplier: 'Finance Ops', modules: ['auth'] });
  assert.equal(u1.id, u2.id);
  const list = await store.readUploads();
  assert.equal(list.length, 1); assert.deepEqual(list[0].modules, ['billing', 'auth']);
  assert.deepEqual(docsByModule(list), { billing: 1, auth: 1 });
  assert.match(await store.readText(u1.id), /retried 5 times/);
  const llm = fake(['[{"rule":"Retry 5 times every 12 hours","quote":"retried 5 times every 12 hours","confidence":"confirmed"}]', '[{"ruleIndex":0,"candidateId":"billing:src/billing/retry.py:1","verdict":"conflicts","why":"differs"}]']);
  const r = await analyseUpload(store, llm, u1.id, retry);
  assert.equal(r.newConflicts.length, 1);
  assert.equal((await store.readAssumptions())[0].status, 'conflict');
  await write(root, 'in/bad.bin', 'x');
  const bad = await addUpload(store, root + '/in/bad.bin', { supplier: 'x', modules: [] });
  assert.equal(bad.status, 'unsupported');
  await assert.rejects(analyseUpload(store, llm, bad.id, retry), /could not be read/);
});

test('model client: redaction wraps calls; endpoint client speaks chat completions; JSON parsing is forgiving', async () => {
  const seen: string[] = [];
  const inner: LlmClient = { async complete(s, u) { seen.push(u); return 'ok'; } };
  let counts: any;
  await redactingClient(inner, true, (n) => { counts = n.counts; }).complete('sys', 'mail ana@example.com');
  assert.doesNotMatch(seen[0], /ana@example/); assert.equal(counts.email, 1);
  const srv = await mockServer((req, body, res) => json(res, 200, { choices: [{ message: { content: 'hello ' + JSON.parse(body).model } }] }));
  try {
    assert.equal(await endpointClient(srv.url + '/v1', 'm1', 'key', fetch).complete('s', 'u'), 'hello m1');
    assert.equal(srv.requests[0].headers.authorization, 'Bearer key'); assert.equal(srv.requests[0].url, '/v1/chat/completions');
  } finally { await srv.close(); }
  assert.deepEqual(parseJsonLoose('Sure! ```json\n{"a":1}\n``` hope that helps'), { a: 1 });
  assert.deepEqual(parseJsonLoose('prefix [1,2] suffix'), [1, 2]);
  assert.equal(parseJsonLoose('nothing'), undefined);
  assert.equal(await fs.stat(srv.url.slice(0, 0) || '.').then(() => true), true);
});
