import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JiraClient, adfToText, hasAcceptanceCriteria } from '../src/core/connectors/jira';
import { SonarClient, mapSeverity } from '../src/core/connectors/sonar';
import { json, mockServer } from './helpers';

test('adfToText flattens Atlassian Document Format', () => {
  const adf = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Retry failed charges.' }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Given a failure' }] }] }] }] };
  assert.match(adfToText(adf), /Retry failed charges\.\nGiven a failure/);
});

test('acceptance criteria heuristic', () => {
  assert.equal(hasAcceptanceCriteria('Acceptance criteria:\n- it works'), true);
  assert.equal(hasAcceptanceCriteria('Given a card, when it fails, then we retry'), true);
  assert.equal(hasAcceptanceCriteria('- [ ] one\n- [x] two'), true);
  assert.equal(hasAcceptanceCriteria('Please fix the thing'), false);
  assert.equal(hasAcceptanceCriteria(''), false);
});

test('Jira Cloud: Basic auth, search/jql with nextPageToken paging', async () => {
  const srv = await mockServer((req, body, res) => {
    if (req.url === '/rest/api/3/myself') return json(res, 200, { displayName: 'Ana' });
    if (req.url!.startsWith('/rest/api/3/project/')) return json(res, 200, {});
    if (req.url === '/rest/api/3/search/jql') {
      const b = JSON.parse(body);
      if (!b.nextPageToken) return json(res, 200, { issues: [{ key: 'PAY-1', fields: { summary: 'a', description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Acceptance criteria: x' }] }] }, status: { name: 'Open', statusCategory: { key: 'new' } }, issuetype: { name: 'Story' }, components: [{ name: 'billing' }], labels: [] } }], nextPageToken: 'T2' });
      return json(res, 200, { issues: [{ key: 'PAY-2', fields: { summary: 'b', description: 'plain', status: { name: 'Done' }, issuetype: { name: 'Bug' }, components: [], labels: ['auth'] } }], isLast: true });
    }
    json(res, 404, {});
  });
  try {
    const c = new JiraClient({ deployment: 'cloud', baseUrl: srv.url, email: 'a@x.com', projectKeys: ['PAY'] }, 'tok', fetch);
    const t = await c.test();
    assert.equal(t.ok, true, t.detail);
    assert.equal(srv.requests[0].headers.authorization, 'Basic ' + Buffer.from('a@x.com:tok').toString('base64'));
    const r = await c.fetchIssues(100);
    assert.deepEqual(r.issues.map((i) => i.key), ['PAY-1', 'PAY-2']);
    assert.equal(r.issues[0].hasAcceptanceCriteria, true);
    assert.deepEqual(r.issues[0].components, ['billing']);
    const second = JSON.parse(srv.requests.filter((q) => q.url === '/rest/api/3/search/jql')[1].body);
    assert.equal(second.nextPageToken, 'T2');
    assert.match(JSON.parse(srv.requests.filter((q) => q.url === '/rest/api/3/search/jql')[0].body).jql, /project in \("PAY"\) ORDER BY updated DESC/);
  } finally { await srv.close(); }
});

test('Jira Cloud without an email fails with a clear hint', async () => {
  const c = new JiraClient({ deployment: 'cloud', baseUrl: 'http://x', projectKeys: [] }, 'tok', fetch);
  const t = await c.test();
  assert.equal(t.ok, false); assert.match(t.detail, /email/i);
});

test('Jira Data Center: Bearer auth and startAt paging', async () => {
  const srv = await mockServer((req, body, res) => {
    if (req.url === '/rest/api/2/search') {
      const b = JSON.parse(body);
      const all = [1, 2, 3].map((n) => ({ key: 'DC-' + n, fields: { summary: 's', description: 'd', status: { name: 'Open' }, issuetype: { name: 'Task' } } }));
      return json(res, 200, { issues: all.slice(b.startAt, b.startAt + 2), total: 3 });
    }
    json(res, 404, {});
  });
  try {
    const c = new JiraClient({ deployment: 'datacenter', baseUrl: srv.url, projectKeys: ['DC'], extraJql: 'type = Story' }, 'pat', fetch);
    const orig = (c as any).fetchIssues.bind(c);
    const r = await orig(100);
    assert.equal(r.issues.length, 3);
    assert.equal(srv.requests[0].headers.authorization, 'Bearer pat');
    assert.match(JSON.parse(srv.requests[0].body).jql, /\(type = Story\) AND project in/);
  } finally { await srv.close(); }
});

test('Jira 410 on removed endpoints gets a hint', async () => {
  const srv = await mockServer((_req, _b, res) => json(res, 410, { errorMessages: ['The requested API has been removed.'] }));
  try {
    const t = await new JiraClient({ deployment: 'cloud', baseUrl: srv.url, email: 'a@x.com', projectKeys: [] }, 't', fetch).test();
    assert.equal(t.ok, false); assert.match(t.hint ?? '', /search\/jql/);
  } finally { await srv.close(); }
});

test('Sonar: Bearer auth, paging, expiry header, severity mapping', async () => {
  const srv = await mockServer((req, _b, res) => {
    const u = new URL(req.url!, 'http://x');
    const hdr = { 'SonarQube-Authentication-Token-Expiration': '2027-01-01T00:00:00+0000' };
    if (u.pathname === '/api/authentication/validate') return json(res, 200, { valid: true }, hdr);
    if (u.pathname === '/api/components/show') return json(res, 200, { component: { name: 'Payments' } }, hdr);
    if (u.pathname === '/api/measures/component') return json(res, 200, { component: { measures: [{ metric: 'ncloc', value: '1000' }, { metric: 'security_rating', value: '3.0' }] } }, hdr);
    if (u.pathname === '/api/measures/component_tree') return json(res, 200, { paging: { total: 2 }, components: [
      { key: 'P:src/billing', path: 'src/billing', measures: [{ metric: 'ncloc', value: '600' }, { metric: 'lines_to_cover', value: '200' }, { metric: 'uncovered_lines', value: '100' }, { metric: 'duplicated_lines_density', value: '4.0' }] },
      { key: 'P:src/invoicing', path: 'src/invoicing', measures: [{ metric: 'ncloc', value: '400' }] }] }, hdr);
    if (u.pathname === '/api/issues/search') return json(res, 200, { paging: { total: 2 }, issues: [{ component: 'P:src/billing/retry.py', severity: 'CRITICAL' }, { component: 'P:src/invoicing/x.py', impacts: [{ severity: 'HIGH' }] }] }, hdr);
    if (u.pathname === '/api/hotspots/search') return json(res, 200, { paging: { total: 1 }, hotspots: [{ component: 'P:src/billing/pay.py', status: 'TO_REVIEW' }] }, hdr);
    if (u.pathname === '/api/qualitygates/project_status') return json(res, 200, { projectStatus: { status: 'OK' } }, hdr);
    json(res, 404, {});
  });
  try {
    const c = new SonarClient({ baseUrl: srv.url, projectKey: 'P', branch: 'main' }, 'sq-token', fetch);
    const t = await c.test();
    assert.equal(t.ok, true, t.detail);
    assert.equal(t.expiresAt, '2027-01-01T00:00:00+0000');
    const d = await c.fetchAll();
    assert.equal(srv.requests[0].headers.authorization, 'Bearer sq-token');
    assert.equal(d.overall.ncloc, 1000);
    assert.equal(d.directories.length, 2);
    assert.equal(d.directories[0].measures.lines_to_cover, 200);
    assert.deepEqual(d.vulnerabilities.map((v) => v.severity), ['critical', 'critical']);
    assert.equal(d.hotspots.length, 1);
    assert.equal(d.gate, 'OK');
    assert.ok(srv.requests.some((r) => r.url.includes('branch=main')));
  } finally { await srv.close(); }
});

test('Sonar rejects invalid tokens with a hint', async () => {
  const srv = await mockServer((_r, _b, res) => json(res, 401, { errors: [{ msg: 'Unauthorized' }] }));
  try {
    const t = await new SonarClient({ baseUrl: srv.url, projectKey: 'P' }, 'bad', fetch).test();
    assert.equal(t.ok, false); assert.match(t.hint ?? '', /token/i);
  } finally { await srv.close(); }
});

test('mapSeverity handles legacy and impact severities', () => {
  assert.equal(mapSeverity({ severity: 'BLOCKER' }), 'blocker');
  assert.equal(mapSeverity({ impacts: [{ severity: 'MEDIUM' }] }), 'major');
  assert.equal(mapSeverity({}), 'info');
});
