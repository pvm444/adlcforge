import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveBmad } from '../src/core/bmad/paths';
import { safeWrite } from '../src/core/bmad/writers';
import { Service } from '../src/core/service';
import { MemorySecrets, SECRET_KEYS } from '../src/core/store';
import { contextLevel, assumptionsFor, preflight } from '../src/core/agentTools';
import { json, makeRepo, mockServer, tmpDir, write } from './helpers';

test('BMAD paths: defaults when absent, four-layer merge when present, outside-workspace paths refused', async () => {
  const none = await tmpDir();
  const d = await resolveBmad(none);
  assert.equal(d.installed, false);
  assert.equal(d.planningArtifacts, '_bmad-output/planning-artifacts');
  assert.equal(d.implementationArtifacts, '_bmad-output/implementation-artifacts');
  assert.equal(d.projectKnowledge, 'docs');
  assert.ok(d.warnings.some((w) => /not installed/.test(w)));

  const root = await tmpDir();
  await write(root, '_bmad/config.toml', '[core]\noutput_folder = "out"\n[modules.bmm]\nproject_knowledge = "docs"\n');
  await write(root, '_bmad/custom/config.toml', '[modules.bmm]\nplanning_artifacts = "{output_folder}/plans"\nproject_knowledge = "knowledge"\n');
  await write(root, '_bmad/config.user.toml', '[modules.bmm]\nimplementation_artifacts = "{project-root}/work"\n');
  const p = await resolveBmad(root);
  assert.equal(p.source, 'config'); assert.equal(p.outputFolder, 'out');
  assert.equal(p.planningArtifacts, 'out/plans'); assert.equal(p.projectKnowledge, 'knowledge'); assert.equal(p.implementationArtifacts, 'work');

  const bad = await tmpDir();
  await write(bad, '_bmad/config.toml', '[core]\noutput_folder = "../escape"\n');
  await assert.rejects(resolveBmad(bad), /outside this workspace/);
  const broken = await tmpDir();
  await write(broken, '_bmad/config.toml', '[core\nbroken');
  await assert.rejects(resolveBmad(broken), /config\.toml could not be read/);
});

test('safeWrite: never overwrites human files, never escapes the workspace, is idempotent', async () => {
  const root = await tmpDir();
  await write(root, 'docs/mine.md', 'written by a person');
  assert.equal((await safeWrite(root, 'docs/mine.md', '---\ngenerated-by: adlcforge\n---\nx')).action, 'skipped');
  assert.equal(await fs.readFile(path.join(root, 'docs/mine.md'), 'utf8'), 'written by a person');
  const content = '---\ngenerated-by: adlcforge\ngenerated-at: A\n---\nbody';
  assert.equal((await safeWrite(root, 'docs/new.md', content)).action, 'created');
  assert.equal((await safeWrite(root, 'docs/new.md', content.replace('generated-at: A', 'generated-at: B'))).action, 'unchanged');
  assert.equal((await safeWrite(root, 'docs/new.md', content + ' more')).action, 'updated');
  assert.equal((await safeWrite(root, '../evil.md', content)).action, 'skipped');
  const outside = await tmpDir();
  await fs.symlink(outside, path.join(root, 'link'));
  assert.equal((await safeWrite(root, 'link/x.md', content)).action, 'skipped');
  await assert.rejects(fs.access(path.join(outside, 'x.md')));
});

async function setup() {
  const root = await makeRepo();
  const jira = await mockServer((req, _b, res) => {
    if (req.url === '/rest/api/3/search/jql') return json(res, 200, { isLast: true, issues: [{ key: 'PAY-101', fields: { summary: 'retry', description: 'Acceptance criteria: retry', status: { name: 'Done' }, issuetype: { name: 'Story' }, components: [{ name: 'billing' }] } }] });
    json(res, 404, {});
  });
  const sonar = await mockServer((req, _b, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/api/authentication/validate') return json(res, 200, { valid: true });
    if (u.pathname === '/api/components/show') return json(res, 200, { component: { name: 'Payments' } });
    if (u.pathname === '/api/measures/component') return json(res, 200, { component: { measures: [] } });
    if (u.pathname === '/api/measures/component_tree') return json(res, 200, { paging: { total: 2 }, components: [
      { key: 'P:src/billing', path: 'src/billing', measures: [{ metric: 'ncloc', value: '600' }, { metric: 'lines_to_cover', value: '200' }, { metric: 'uncovered_lines', value: '120' }] },
      { key: 'P:src/invoicing', path: 'src/invoicing', measures: [{ metric: 'ncloc', value: '100' }, { metric: 'lines_to_cover', value: '50' }, { metric: 'uncovered_lines', value: '5' }] }] });
    if (u.pathname === '/api/issues/search') return json(res, 200, { paging: { total: 1 }, issues: [{ component: 'P:src/billing/retry.py', severity: 'CRITICAL' }] });
    if (u.pathname === '/api/hotspots/search') return json(res, 200, { paging: { total: 0 }, hotspots: [] });
    if (u.pathname === '/api/qualitygates/project_status') return json(res, 200, { projectStatus: { status: 'ERROR' } });
    json(res, 404, {});
  });
  const secrets = new MemorySecrets(); await secrets.set(SECRET_KEYS.jira, 'jt'); await secrets.set(SECRET_KEYS.sonar, 'st');
  const svc = new Service({ root, secrets, actor: () => 'Mary Analyst' });
  await svc.init('Payments');
  const cfg = await svc.config();
  cfg.jira = { deployment: 'cloud', baseUrl: jira.url, email: 'a@b.c', projectKeys: ['PAY'] };
  cfg.sonar = { baseUrl: sonar.url, projectKey: 'P' };
  await svc.store.writeConfig(cfg);
  return { root, svc, close: async () => { await jira.close(); await sonar.close(); } };
}

test('service end to end: assess, interview, approve, write BMAD files, agent tools, release refresh', async () => {
  const { root, svc, close } = await setup();
  try {
    const conn = await svc.testConnections();
    assert.equal(conn.sonar?.ok, true);
    const a = await svc.assess({ sync: true });
    const billing = a.modules.find((m) => m.name === 'billing')!;
    assert.ok(billing.level <= 2); assert.equal(billing.access, 'Read-only analysis');
    assert.ok(a.sources.every((s) => s.name !== 'Jira' || s.status === 'Ready'));

    // Interview
    const qs = await svc.generateQuestions();
    assert.ok(qs.some((q) => q.kind === 'criticality' && q.module === 'billing'));
    const rule = qs.find((q) => q.kind === 'rule' && /MAX_ATTEMPTS/.test(q.prompt))!;
    assert.equal((await svc.generateQuestions()).length, 0); // no duplicates
    const asm = await svc.answer(rule.id, 'rule', 'Contract clause 4.2', 'Finance Ops');
    assert.equal(asm.status, 'pending_review');
    const crit = qs.find((q) => q.kind === 'criticality')!;
    const critAsm = await svc.answer(crit.id, 'high', undefined, 'Product Owner');
    // Nothing leaves the register before approval
    let out = await svc.writeBmad();
    assert.equal(out.some((r) => /functional-kb\/billing/.test(r.path)), false);
    await assert.rejects(svc.approve('A-999'), /No assumption/);
    await svc.approve(asm.id); await svc.approve(critAsm.id);
    out = await svc.writeBmad();
    const kb = out.find((r) => /functional-kb\/billing\.md/.test(r.path))!;
    assert.equal(kb.action, 'created');
    const kbText = await fs.readFile(path.join(root, kb.path), 'utf8');
    assert.match(kbText, /generated-by: adlcforge/); assert.match(kbText, /MAX_ATTEMPTS = 3, RETRY_DELAY_HOURS = 6/); assert.match(kbText, /Approved by: Mary Analyst/);
    assert.ok(out.some((r) => /context-maturity\/report\.md/.test(r.path)));
    assert.ok(out.some((r) => /planning-artifacts\/adlcforge-gap-stories\.md/.test(r.path)));
    const proposal = await fs.readFile(path.join(root, '.adlcforge/proposals/agents-block.md'), 'utf8');
    assert.match(proposal, /bmad-project-context/); assert.match(proposal, /MAX_ATTEMPTS/);
    assert.ok(!(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8')).includes('adlcforge')); // AGENTS.md is never touched

    // Re-assess: approval raises the documentation score, approved criticality lifts the read-only lock
    const a2 = await svc.assess();
    assert.ok(a2.modules.find((m) => m.name === 'billing')!.scores.documentation.score! > billing.scores.documentation.score!);
    assert.equal(a2.modules.find((m) => m.name === 'billing')!.criticality, 'high');

    // Agent tools
    const env = await svc.env();
    assert.match(contextLevel(env, { path: 'src/billing/retry.py' }), /Module billing: L\d/);
    assert.match(contextLevel(env, { module: 'nope' }), /not in the latest assessment/);
    assert.match(assumptionsFor(env, 'billing'), /MAX_ATTEMPTS/);
    const pf = preflight(env, ['src/billing/retry.py', 'README.md']);
    assert.equal(pf.modules[0].name, 'billing'); assert.deepEqual(pf.unmapped, ['README.md']);
    const written = await svc.preflight('Story 12: change retries', ['src/billing/retry.py'], true);
    assert.match(written.written!.path, /implementation-artifacts\/adlcforge-preflight-story-12-change-retries\.md/);

    // Release refresh: change cited code -> stale
    await write(root, 'src/billing/retry.py', 'MAX_ATTEMPTS = 5\nRETRY_DELAY_HOURS = 6\n');
    execFileSync('git', ['add', '-A'], { cwd: root }); execFileSync('git', ['commit', '-q', '-m', 'PAY-102 change retries'], { cwd: root });
    const r = await svc.releaseRefresh();
    assert.ok(r.delta.newlyStale.length >= 1, JSON.stringify(r.delta));
    assert.ok(r.written.some((w) => /release-refresh/.test(w.path)));
    const after = (await svc.store.readAssumptions()).find((x) => x.id === asm.id)!;
    assert.equal(after.status, 'stale');
    assert.match(assumptionsFor(await svc.env(), 'billing'), /STALE/);
    // stale item is no longer written as a fact
    const kb2 = await svc.writeBmad(['knowledge']);
    const kbAfter = await fs.readFile(path.join(root, kb.path), 'utf8');
    assert.doesNotMatch(kbAfter, /MAX_ATTEMPTS = 3/);
    void kb2;
    const m = await svc.metrics(); assert.equal(m.stale, 1);
    const audit = await svc.store.readAudit();
    assert.ok(['init', 'sync', 'assess', 'question.answer', 'assumption.approve', 'bmad.write', 'release.refresh'].every((k) => audit.some((e) => e.action === k)));
    assert.equal(audit.find((e) => e.action === 'assumption.approve')!.actor, 'Mary Analyst');
    assert.ok(!JSON.stringify(audit).includes('jt') && !JSON.stringify(audit).includes('"st"')); // keys never in the audit trail
  } finally { await close(); }
});

test('question pack round trip through the service', async () => {
  const { svc, close } = await setup();
  try {
    await svc.assess({ sync: true }); await svc.generateQuestions();
    const ex = await svc.exportPack();
    assert.ok(ex.count > 0);
    const pack = JSON.parse(await fs.readFile(ex.jsonPath, 'utf8'));
    const q = pack.questions.find((x: any) => /MAX_ATTEMPTS/.test(x.prompt));
    const ans = path.join(path.dirname(ex.jsonPath), 'answers.json');
    await fs.writeFile(ans, JSON.stringify({ version: 1, packId: pack.packId, answeredBy: 'Finance Ops', answers: [{ questionId: q.id, optionId: 'workaround' }] }));
    const r = await svc.importAnswerFile(ans);
    assert.equal(r.applied, 1);
    const asm = (await svc.store.readAssumptions())[0];
    assert.equal(asm.confidence, 'likely'); assert.equal(asm.status, 'pending_review');
    await svc.askAgain(asm.id);
    assert.equal((await svc.store.readQuestions()).find((x) => x.id === q.id)!.status, 'open');
  } finally { await close(); }
});

test('analysis without a model reports that it was skipped rather than failing', async () => {
  const { svc, close } = await setup();
  try {
    const root = svc.deps.root; await write(root, 'in/a.md', 'Retries happen 5 times.');
    const u = await svc.upload(root + '/in/a.md', 'Ops', ['billing']);
    const r = await svc.analyse(u.id);
    assert.match(r.skipped!, /Model judgments are off/);
  } finally { await close(); }
});
