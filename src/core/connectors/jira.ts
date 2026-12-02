import { httpJson, HttpError, type Fetch } from '../http';
import type { ProjectConfig } from '../types';

export interface JiraIssue {
  key: string;
  summary: string;
  description: string;
  status: string;
  statusCategory: string;
  type: string;
  components: string[];
  labels: string[];
  created: string;
  updated: string;
  resolved?: string;
  hasAcceptanceCriteria: boolean;
}

export interface TestResult { ok: boolean; detail: string; hint?: string; expiresAt?: string }

type JiraCfg = NonNullable<ProjectConfig['jira']>;

/** Atlassian Document Format to plain text (Jira Cloud v3 descriptions). */
export function adfToText(node: any): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  const blockTypes = new Set(['paragraph', 'heading', 'listItem', 'taskItem', 'blockquote', 'codeBlock', 'tableRow', 'rule']);
  const walk = (n: any): string => {
    if (!n) return '';
    if (n.type === 'text') return n.text ?? '';
    if (n.type === 'hardBreak') return '\n';
    if (n.type === 'mention') return n.attrs?.text ?? '';
    const inner = Array.isArray(n.content) ? n.content.map(walk).join(n.type === 'tableRow' ? ' | ' : '') : '';
    if (n.type === 'taskItem') return `[${n.attrs?.state === 'DONE' ? 'x' : ' '}] ${inner}\n`;
    return blockTypes.has(n.type) ? inner + '\n' : inner;
  };
  return walk(node).replace(/\n{3,}/g, '\n\n').trim();
}

/** Heuristic: does the text carry acceptance criteria? Deterministic; a model can refine it later. */
export function hasAcceptanceCriteria(text: string): boolean {
  if (!text) return false;
  if (/acceptance\s+criteri/i.test(text)) return true;
  if (/\bgiven\b[\s\S]{0,300}\bwhen\b[\s\S]{0,300}\bthen\b/i.test(text)) return true;
  if (/^\s*(?:AC\s*\d*|criteria)\s*[:.)-]/im.test(text)) return true;
  if (/\bdefinition of done\b/i.test(text)) return true;
  const checks = text.match(/^\s*(?:[-*]\s*)?\[[ xX]\]\s+\S/gm);
  return !!checks && checks.length >= 2;
}

export class JiraClient {
  constructor(private cfg: JiraCfg, private token: string, private fetchImpl: Fetch = fetch) {}

  private base(): string { return this.cfg.baseUrl.replace(/\/+$/, ''); }
  private api(): string { return this.cfg.deployment === 'cloud' ? '/rest/api/3' : '/rest/api/2'; }

  private headers(): Record<string, string> {
    if (this.cfg.deployment === 'cloud') {
      const raw = `${this.cfg.email ?? ''}:${this.token}`;
      return { Authorization: 'Basic ' + Buffer.from(raw).toString('base64') };
    }
    return { Authorization: 'Bearer ' + this.token };
  }

  async test(): Promise<TestResult> {
    if (this.cfg.deployment === 'cloud' && !this.cfg.email) return { ok: false, detail: 'Jira Cloud needs the account email as well as the API token.', hint: 'Set the email in .adlcforge/config.json under jira.email.' };
    try {
      const me = await httpJson<any>(this.fetchImpl, this.base() + this.api() + '/myself', { headers: this.headers() });
      const name = me.data?.displayName ?? me.data?.name ?? 'user';
      let projects = '';
      for (const key of this.cfg.projectKeys) {
        try { await httpJson(this.fetchImpl, `${this.base()}${this.api()}/project/${encodeURIComponent(key)}`, { headers: this.headers(), retries: 0 }); projects += ` ${key}:ok`; }
        catch (e) { projects += ` ${key}:${e instanceof HttpError ? e.status : 'error'}`; }
      }
      const bad = /:(?!ok)/.test(projects);
      return { ok: !bad, detail: `Authenticated as ${name}. Projects:${projects || ' none configured'}`, hint: bad ? 'The account cannot see one of the configured projects. Grant it Browse Projects.' : undefined };
    } catch (e) { return { ok: false, detail: String((e as Error).message), hint: this.hint(e) }; }
  }

  private hint(e: unknown): string | undefined {
    if (e instanceof HttpError) {
      if (e.status === 401) return this.cfg.deployment === 'cloud' ? 'Check the email and API token (Basic auth).' : 'Check the personal access token (Bearer auth).';
      if (e.status === 403) return 'The account lacks permission. Use a read-only account with Browse Projects.';
      if (e.status === 404) return 'Check the base URL and project key.';
      if (e.status === 410) return 'This Jira site has removed the old search endpoint; use the enhanced /search/jql endpoint.';
    }
    return undefined;
  }

  buildJql(): string {
    const proj = `project in (${this.cfg.projectKeys.map((k) => `"${k}"`).join(', ')})`;
    return (this.cfg.extraJql ? `(${this.cfg.extraJql}) AND ${proj}` : proj) + ' ORDER BY updated DESC';
  }

  async fetchIssues(maxIssues = 5000, onProgress?: (n: number) => void): Promise<{ issues: JiraIssue[]; truncated: boolean }> {
    const fields = ['summary', 'description', 'status', 'issuetype', 'components', 'labels', 'created', 'updated', 'resolutiondate'];
    const issues: JiraIssue[] = [];
    const pageSize = 100;
    let truncated = false;
    if (this.cfg.deployment === 'cloud') {
      // Enhanced search: token-based paging, no total count.
      let token: string | undefined;
      for (;;) {
        const body: any = { jql: this.buildJql(), fields, maxResults: pageSize };
        if (token) body.nextPageToken = token;
        const res = await httpJson<any>(this.fetchImpl, this.base() + '/rest/api/3/search/jql', { method: 'POST', body, headers: this.headers() });
        for (const raw of res.data?.issues ?? []) issues.push(this.normalise(raw));
        onProgress?.(issues.length);
        token = res.data?.nextPageToken;
        if (!token || res.data?.isLast === true) break;
        if (issues.length >= maxIssues) { truncated = true; break; }
      }
    } else {
      let startAt = 0;
      for (;;) {
        const res = await httpJson<any>(this.fetchImpl, this.base() + '/rest/api/2/search', { method: 'POST', body: { jql: this.buildJql(), fields, startAt, maxResults: pageSize }, headers: this.headers() });
        const batch: any[] = res.data?.issues ?? [];
        for (const raw of batch) issues.push(this.normalise(raw));
        onProgress?.(issues.length);
        startAt += batch.length;
        if (batch.length === 0 || startAt >= (res.data?.total ?? 0)) break;
        if (issues.length >= maxIssues) { truncated = true; break; }
      }
    }
    if (issues.length > maxIssues) { issues.length = maxIssues; truncated = true; }
    return { issues, truncated };
  }

  private normalise(raw: any): JiraIssue {
    const f = raw.fields ?? {};
    const description = typeof f.description === 'string' ? f.description : adfToText(f.description);
    return {
      key: raw.key,
      summary: f.summary ?? '',
      description,
      status: f.status?.name ?? '',
      statusCategory: f.status?.statusCategory?.key ?? '',
      type: f.issuetype?.name ?? '',
      components: (f.components ?? []).map((c: any) => c.name),
      labels: f.labels ?? [],
      created: f.created ?? '',
      updated: f.updated ?? '',
      resolved: f.resolutiondate ?? undefined,
      hasAcceptanceCriteria: hasAcceptanceCriteria(description),
    };
  }
}
