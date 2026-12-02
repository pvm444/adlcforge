import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import JSZip from 'jszip';
import { assess } from '../src/core/scoring/engine';
import { DEFAULT_RULES } from '../src/core/scoring/rules';
import { buildInputs, runSync } from '../src/core/ingest';
import { scanFile, isDocumented } from '../src/core/candidates';
import { detectModules, makeModuleResolver } from '../src/core/modules';
import { MemorySecrets, SECRET_KEYS, Store } from '../src/core/store';
import { parseCobertura, parseLcov } from '../src/core/connectors/coverage';
import { extractText, xlsxToText } from '../src/core/connectors/parsers';
import { redact } from '../src/core/redact';
import type { Assumption, ProjectConfig, ProjectInputs } from '../src/core/types';
import { json, makeRepo, mockServer } from './helpers';

const cfg = (over: Partial<ProjectConfig> = {}): ProjectConfig => ({ version: 1, projectName: 'Payments', modules: [], jira: { deployment: 'cloud', baseUrl: 'x', email: 'a@b.c', projectKeys: ['PAY'] }, ...over });

const mod = (o: any = {}) => ({ testFiles: 10, sourceFiles: 20, moduleDocFiles: 1, uploadedDocs: 2, ncloc: 2000, coveragePct: 70, vulns: { blocker: 0, critical: 0, major: 0, minor: 0, info: 0 }, hotspotsToReview: 0, duplicationPct: 2, codeSmells: 20, cognitiveComplexity: 200, jira: { issues: 10, withAcceptanceCriteria: 8, withDescription: 10, linkedToCommits: 8 }, commitsTotal: 10, commitsWithIssueKey: 9, ruleCandidates: 0, ...o });

const inputs = (mods: Record<string, any>, project: Partial<ProjectInputs['project']> = {}): ProjectInputs => ({
  commit: 'abc1234', syncedAt: '2026-11-21T00:00:00Z', modules: mods,
  project: { agentsMd: true, agentsHasCommands: true, bmadBlock: true, projectContextFile: false, ...project }, sources: [],
});

const ctx = (a: Assumption[] = [], history = 0) => ({ config: cfg({ modules: [] }), assumptions: a, questions: [], history });

test('healthy module reaches a high level and gets story-level access', () => {
  const a = assess(inputs({ good: mod({ moduleDocFiles: 1 }) }), ctx());
  const m = a.modules[0];
  assert.ok(m.level >= 3, `level ${m.level}, overall ${m.overall}`);
  assert.match(m.access, /Story-level|Review|Autonomous/);
});

test('open critical vulnerabilities cap the module and project at L2 and force read-only when criticality is unknown', () => {
  const a = assess(inputs({ billing: mod({ vulns: { blocker: 0, critical: 3, major: 0, minor: 0, info: 0 } }), notif: mod() }), ctx());
  const b = a.modules.find((m) => m.name === 'billing')!;
  assert.ok(b.rawLevel >= 3 || b.level <= 2);
  assert.ok(b.level <= 2);
  assert.equal(b.access, 'Read-only analysis');
  assert.ok(a.level <= 2);
  assert.match(a.caps[0].reason, /3 unresolved critical or blocker vulnerabilities in billing/);
});

test('missing coverage data caps the module at L1 and is the weakest dimension', () => {
  const a = assess(inputs({ x: mod({ coveragePct: undefined }) }), ctx());
  assert.equal(a.modules[0].level <= 1, true);
  assert.equal(a.modules[0].weakest, 'verification');
  assert.equal(a.modules[0].scores.verification.confidence, 'unknown');
});

test('unresolved conflicts cap at L3 and are listed as a stakeholder gap', () => {
  const conflict: Assumption = { id: 'A-023', statement: 's', confidence: 'unknown', status: 'conflict', module: 'good', owner: 'PO', source: 'doc vs code', evidence: [], reviewBy: '', createdAt: '', updatedAt: '' };
  const a = assess(inputs({ good: mod({ moduleDocFiles: 3, uploadedDocs: 3 }) }), ctx([conflict]));
  assert.ok(a.modules[0].level <= 3);
  assert.ok(a.modules[0].caps.some((c) => /conflict/.test(c.reason)));
  assert.ok(a.gaps.some((g) => g.kind === 'stakeholder' && /disagree/.test(g.title)));
});

test('project level is the size-weighted median of module levels', () => {
  const small = (o: any) => mod({ ncloc: 100, ...o });
  const weak = small({ coveragePct: 5, jira: { issues: 5, withAcceptanceCriteria: 0, withDescription: 0, linkedToCommits: 0 }, uploadedDocs: 0, moduleDocFiles: 0 });
  const a = assess(inputs({ w1: weak, w2: weak, big: mod({ ncloc: 50000 }) }), ctx());
  assert.equal(a.level, a.modules.find((m) => m.name === 'big')!.level);
});

test('level 5 needs refresh history', () => {
  const perfect = mod({ coveragePct: 100, duplicationPct: 0, codeSmells: 0, cognitiveComplexity: 50, testFiles: 20, sourceFiles: 20, ruleCandidates: 0, uploadedDocs: 5 });
  const none = assess(inputs({ a: perfect }), ctx([], 0));
  const some = assess(inputs({ a: perfect }), ctx([], 3));
  assert.ok(none.modules[0].level <= 4);
  assert.equal(some.modules[0].level >= none.modules[0].level, true);
});

test('next level guidance names unmet requirements', () => {
  const a = assess(inputs({ a: mod({ uploadedDocs: 0, moduleDocFiles: 0, jira: { issues: 10, withAcceptanceCriteria: 0, withDescription: 2, linkedToCommits: 1 } }) }, { agentsMd: false, agentsHasCommands: false, bmadBlock: false }), ctx());
  assert.ok(a.nextLevelNeeds.length > 0);
  assert.ok(a.nextLevelNeeds.some((n) => /Functional documentation|Intent/.test(n)));
});

test('rules are overridable per project', () => {
  const base = assess(inputs({ a: mod() }), ctx());
  const strict = assess(inputs({ a: mod() }), { ...ctx(), rules: { ...DEFAULT_RULES, levelOverall: [95, 96, 97, 98, 99] } });
  assert.ok(strict.modules[0].level < base.modules[0].level);
});

test('approved criticality lifts the read-only restriction', () => {
  const crit: Assumption = { id: 'A-1', statement: 'billing is high criticality', confidence: 'confirmed', status: 'approved', module: 'billing', owner: 'x', source: 'answer', evidence: [], reviewBy: '', facet: { key: 'criticality', value: 'high' }, createdAt: '', updatedAt: '' };
  const a = assess(inputs({ billing: mod({ vulns: { blocker: 0, critical: 1, major: 0, minor: 0, info: 0 } }) }), ctx([crit]));
  assert.equal(a.modules[0].criticality, 'high');
  assert.notEqual(a.modules[0].access, 'Story-level changes');
});

test('rule candidates: finds policy constants, groups them, and skips documented ones', () => {
  const py = 'MAX_ATTEMPTS = 3\nRETRY_DELAY_HOURS = 6\nNAME = "x"\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\n\nDAILY_LIMIT = 500\n';
  const c = scanFile('billing', 'src/billing/retry.py', py);
  assert.equal(c.length, 2);
  assert.deepEqual(c[0].constants.map((k) => k.name), ['MAX_ATTEMPTS', 'RETRY_DELAY_HOURS']);
  assert.equal(c[0].evidence[0].line, 1);
  assert.equal(isDocumented(c[0], 'Failed charges are retried after a delay of 6 hours.'), true);
  assert.equal(isDocumented(c[0], 'Nothing relevant here, only 42.'), false);
  const ts = scanFile('m', 'a.ts', "export const REQUEST_TIMEOUT_MS = 30 * 1000;\nconst notPolicy = 5;\n");
  assert.equal(ts[0].constants[0].value, '30 * 1000');
});

test('module detection and resolver', () => {
  const mods = detectModules(['src/billing/a.py', 'src/auth/b.py', 'tests/x.py', 'docs/a.md']);
  assert.deepEqual(mods.map((m) => m.name), ['auth', 'billing']);
  const r = makeModuleResolver([{ name: 'a', paths: ['src/a'] }, { name: 'a-sub', paths: ['src/a/sub'] }, { name: 'glob', paths: ['svc/**/api'] }]);
  assert.equal(r('src/a/x.py'), 'a'); assert.equal(r('src/a/sub/x.py'), 'a-sub'); assert.equal(r('svc/one/api/h.py'), 'glob'); assert.equal(r('other/x'), undefined);
});

test('coverage parsers', () => {
  const lcov = 'SF:src/a.py\nDA:1,1\nDA:2,0\nDA:3,4\nend_of_record\n';
  assert.deepEqual(parseLcov(lcov), [{ path: 'src/a.py', lines: 3, covered: 2 }]);
  const xml = '<coverage><packages><package><classes><class name="a" filename="src/b.py"><lines><line number="1" hits="1"/><line number="2" hits="0"/></lines></class></classes></package></packages></coverage>';
  assert.deepEqual(parseCobertura(xml), [{ path: 'src/b.py', lines: 2, covered: 1 }]);
});

test('document parsers: text, html and a generated xlsx', async () => {
  assert.equal((await extractText('a.md', Buffer.from('# Hi'))).text, '# Hi');
  assert.match((await extractText('a.html', Buffer.from('<p>Hello <b>you</b></p><script>x()</script>'))).text, /Hello you/);
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook><sheets><sheet name="Refunds" sheetId="1"/></sheets></workbook>');
  zip.file('xl/sharedStrings.xml', '<sst><si><t>Limit</t></si><si><t>Manual approval</t></si></sst>');
  zip.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>500</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>');
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const t = await xlsxToText(buf);
  assert.match(t, /Sheet: Refunds\nLimit\t500\nManual approval/);
  assert.equal((await extractText('a.bin', Buffer.from('x'))).status, 'unsupported');
});

test('redaction removes emails, secrets, IBANs, valid card numbers and keeps ordinary numbers', () => {
  const r = redact('Mail ana@example.com, token=abcdef123456, IBAN DE89 3704 0044 0532 0130 00, card 4111 1111 1111 1111, retries 3 times, order 1234567890123456.');
  assert.doesNotMatch(r.text, /ana@example\.com|abcdef123456|DE89|4111/);
  assert.match(r.text, /retries 3 times/);
  assert.match(r.text, /order 1234567890123456/);
  assert.ok(r.counts.email && r.counts.card && r.counts.iban && r.counts.secret);
});

test('end to end sync: git repo + mock Jira + mock Sonar -> inputs -> assessment', async () => {
  const root = await makeRepo();
  const jira = await mockServer((req, _b, res) => {
    if (req.url === '/rest/api/3/search/jql') return json(res, 200, { isLast: true, issues: [
      { key: 'PAY-101', fields: { summary: 'retry', description: 'Acceptance criteria: retry 3 times', status: { name: 'Done' }, issuetype: { name: 'Story' }, components: [{ name: 'billing' }] } },
      { key: 'PAY-102', fields: { summary: 'x', description: '', status: { name: 'Open' }, issuetype: { name: 'Story' }, components: [{ name: 'invoicing' }] } }] });
    json(res, 404, {});
  });
  const sonar = await mockServer((req, _b, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/api/measures/component') return json(res, 200, { component: { measures: [] } });
    if (u.pathname === '/api/measures/component_tree') return json(res, 200, { paging: { total: 2 }, components: [
      { key: 'P:src/billing', path: 'src/billing', measures: [{ metric: 'ncloc', value: '600' }, { metric: 'lines_to_cover', value: '200' }, { metric: 'uncovered_lines', value: '120' }] },
      { key: 'P:src/invoicing', path: 'src/invoicing', measures: [{ metric: 'ncloc', value: '100' }, { metric: 'lines_to_cover', value: '50' }, { metric: 'uncovered_lines', value: '5' }] }] });
    if (u.pathname === '/api/issues/search') return json(res, 200, { paging: { total: 1 }, issues: [{ component: 'P:src/billing/retry.py', severity: 'CRITICAL' }] });
    if (u.pathname === '/api/hotspots/search') return json(res, 200, { paging: { total: 0 }, hotspots: [] });
    if (u.pathname === '/api/qualitygates/project_status') return json(res, 200, { projectStatus: { status: 'ERROR' } });
    json(res, 404, {});
  });
  try {
    const store = new Store(root);
    await store.ensureLayout();
    await store.writeConfig(cfg({ jira: { deployment: 'cloud', baseUrl: jira.url, email: 'a@b.c', projectKeys: ['PAY'] }, sonar: { baseUrl: sonar.url, projectKey: 'P' }, modules: [] }));
    const secrets = new MemorySecrets(); await secrets.set(SECRET_KEYS.jira, 'jt'); await secrets.set(SECRET_KEYS.sonar, 'st');
    const r = await runSync({ store, secrets });
    assert.deepEqual(r.warnings, []);
    const b = r.inputs.modules.billing; const i = r.inputs.modules.invoicing;
    assert.equal(b.coveragePct, 40); assert.equal(i.coveragePct, 90);
    assert.equal(b.vulns!.critical, 1);
    assert.equal(b.jira!.issues, 1); assert.equal(b.jira!.withAcceptanceCriteria, 1); assert.equal(b.jira!.linkedToCommits, 1);
    assert.equal(i.jira!.withAcceptanceCriteria, 0);
    assert.equal(b.testFiles, 0);
    assert.equal(b.moduleDocFiles, 1);
    assert.equal(b.ruleCandidates, 2);
    assert.equal(r.inputs.project.agentsMd, true); assert.equal(r.inputs.project.agentsHasCommands, true);
    assert.equal(r.inputs.project.sonarGate, 'ERROR');
    assert.equal(r.inputs.sources.find((s) => s.name === 'Jira')!.status, 'Ready');
    const a = assess(r.inputs, { config: (await store.readConfig())!, assumptions: [], questions: [], history: 0 });
    assert.equal(a.modules.length, 2);
    assert.ok(a.modules.find((m) => m.name === 'billing')!.caps.some((c) => /critical/.test(c.reason)));
    assert.ok(a.gaps.length > 0);
    assert.ok((await fs.readFile(root + '/.adlcforge/audit.jsonl', 'utf8')).includes('"sync"'));
  } finally { await jira.close(); await sonar.close(); }
});

test('sync degrades to warnings when a token is missing or a server fails', async () => {
  const root = await makeRepo();
  const bad = await mockServer((_r, _b, res) => json(res, 401, {}));
  try {
    const store = new Store(root); await store.ensureLayout();
    await store.writeConfig(cfg({ jira: { deployment: 'datacenter', baseUrl: bad.url, projectKeys: ['PAY'] }, sonar: { baseUrl: bad.url, projectKey: 'P' } }));
    const secrets = new MemorySecrets(); await secrets.set(SECRET_KEYS.jira, 'x');
    const r = await runSync({ store, secrets });
    assert.ok(r.warnings.some((w) => /Jira sync failed/.test(w)));
    assert.ok(r.warnings.some((w) => /Sonar is configured but no token/.test(w)));
    assert.equal(r.inputs.sources.find((s) => s.name === 'Sonar')!.status, 'Missing');
  } finally { await bad.close(); }
});
