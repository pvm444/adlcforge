import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esc, shell } from '../src/ui/html';
import { dashboardBody } from '../src/ui/dashboard';
import { interviewBody } from '../src/ui/interview';
import { registerBody } from '../src/ui/register';
import { uploadsBody } from '../src/ui/uploads';
import { isSafeUrl } from '../src/core/util';
import type { Assumption, Question, UploadRecord } from '../src/core/types';

const evil = '<img src=x onerror=alert(1)>"\'';

test('esc neutralises markup', () => {
  const e = esc(evil);
  assert.doesNotMatch(e, /[<>]/);
  assert.match(e, /&lt;img/);
});

test('shell sets a strict CSP and only nonce-tagged scripts', () => {
  const h = shell('t', '<p>x</p>', 'NONCE', 'vscode-webview://x');
  assert.match(h, /default-src 'none'/);
  assert.match(h, /script-src 'nonce-NONCE'/);
  assert.doesNotMatch(h, /unsafe-inline|unsafe-eval/);
  for (const m of h.matchAll(/<script(?![^>]*nonce="NONCE")[^>]*>/g)) assert.fail('script without nonce: ' + m[0]);
});

const q = (over: Partial<Question> = {}): Question => ({
  id: 'Q-1', module: 'billing', role: 'Product owner', kind: 'rule', prompt: evil, status: 'open', createdAt: '', fingerprint: 'f',
  evidence: [{ kind: 'code', ref: evil, excerpt: evil }],
  options: [{ id: 'a', text: evil, statement: 's', confidence: 'confirmed', effects: [evil] }], ...over,
});
const a = (over: Partial<Assumption> = {}): Assumption => ({
  id: 'A-001', statement: evil, confidence: 'likely', status: 'pending_review', module: 'billing', owner: evil, source: evil, evidence: [{ kind: 'code', ref: evil, excerpt: evil }],
  reviewBy: 'Next release', note: evil, createdAt: '', updatedAt: '', ...over,
});

test('every panel escapes untrusted text from code, tickets and documents', () => {
  const up: UploadRecord = { id: 'U-1', name: evil, supplier: evil, modules: [evil], addedAt: '', sha256: '', bytes: 1, chars: 1, status: 'parsed', error: evil, findings: [{ kind: 'rule', module: evil, text: evil, confidence: 'likely', evidence: [] }] };
  const pages = [
    interviewBody([q(), q({ id: 'Q-2', status: 'answered', answer: { optionId: 'a', detail: evil, answeredBy: evil, answeredAt: '' } })], undefined, [evil]),
    registerBody([a(), a({ id: 'A-002', status: 'conflict' })], undefined),
    uploadsBody([up], [{ name: evil, paths: [] }], true),
  ];
  for (const p of pages) { assert.doesNotMatch(p, /<img/); assert.doesNotMatch(p, /onerror=alert\(1\)>/); }
});

test('register hides facets and offers approve only for pending items', () => {
  const html = registerBody([a({ statement: 'rule one' }), a({ id: 'A-002', status: 'approved', statement: 'rule two', approvedBy: 'sam' }), a({ id: 'A-003', facet: { key: 'criticality', value: 'high' }, statement: 'facet only' })], undefined);
  assert.doesNotMatch(html, /facet only/);
  assert.equal((html.match(/data-act="approve"/g) ?? []).length, 1);
  assert.match(registerBody([a(), a({ id: 'A-002', status: 'approved' })], 'approved'), /A-002/);
  assert.doesNotMatch(registerBody([a(), a({ id: 'A-002', status: 'approved' })], 'approved'), /A-001/);
});

test('interview filters by role and the analyse button is disabled style when model is off', () => {
  const html = interviewBody([q({ id: 'Q-1', role: 'Finance' }), q({ id: 'Q-2', role: 'Security' })], 'Finance', ['Finance', 'Security']);
  assert.match(html, /Q-1/);
  assert.doesNotMatch(html, /data-id="Q-2"/);
  const up = uploadsBody([{ id: 'U-1', name: 'spec.pdf', supplier: 'x', modules: ['billing'], addedAt: '', sha256: '', bytes: 1, chars: 10, status: 'parsed', findings: [] }], [], false);
  assert.match(up, /Model judgments are off/);
});

test('dashboard with no assessment offers to run one', () => {
  assert.match(dashboardBody({ projectName: 'p' }), /data-act="assess"/);
});

test('urls: https required for tokens, http only for localhost', () => {
  assert.equal(isSafeUrl('https://x.atlassian.net'), true);
  assert.equal(isSafeUrl('http://jira.corp.example'), false);
  assert.equal(isSafeUrl('http://localhost:9000'), true);
  assert.equal(isSafeUrl('javascript:alert(1)'), false);
  assert.equal(isSafeUrl('nonsense'), false);
});
