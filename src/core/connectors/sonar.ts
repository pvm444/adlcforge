import { httpJson, HttpError, type Fetch } from '../http';
import type { ProjectConfig, VulnCounts } from '../types';
import type { TestResult } from './jira';

type SonarCfg = NonNullable<ProjectConfig['sonar']>;

export const MEASURE_KEYS = [
  'ncloc', 'lines_to_cover', 'uncovered_lines', 'coverage', 'duplicated_lines_density', 'code_smells', 'bugs',
  'vulnerabilities', 'security_hotspots', 'cognitive_complexity', 'security_rating', 'reliability_rating', 'sqale_rating',
];

export interface SonarDir { path: string; measures: Record<string, number> }
export interface SonarIssue { path: string; severity: keyof VulnCounts }
export interface SonarHotspot { path: string; status: string }

export interface SonarData {
  overall: Record<string, number>;
  directories: SonarDir[];
  vulnerabilities: SonarIssue[];
  hotspots: SonarHotspot[];
  gate?: string;
  expiresAt?: string;
  truncated: boolean;
  warnings: string[];
}

const toNum = (v: unknown): number | undefined => { const n = Number(v); return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? n : undefined; };

export function measuresToRecord(measures: any[] | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of measures ?? []) { const n = toNum(m.value ?? m.period?.value); if (n !== undefined) out[m.metric] = n; }
  return out;
}

/** Map legacy severities and newer impact severities onto four buckets plus info. */
export function mapSeverity(issue: any): keyof VulnCounts {
  const raw: string = String(issue.severity ?? '').toUpperCase() || String((issue.impacts ?? []).map((i: any) => i.severity).find(Boolean) ?? '').toUpperCase();
  switch (raw) {
    case 'BLOCKER': return 'blocker';
    case 'CRITICAL': case 'HIGH': return 'critical';
    case 'MAJOR': case 'MEDIUM': return 'major';
    case 'MINOR': case 'LOW': return 'minor';
    default: return 'info';
  }
}

/** Component keys look like "projectKey:path/to/file"; return the path part. */
export function componentPath(key: string | undefined, path?: string): string {
  if (path) return path.replace(/\\/g, '/');
  if (!key) return '';
  const i = key.indexOf(':');
  return (i >= 0 ? key.slice(i + 1) : key).replace(/\\/g, '/');
}

export class SonarClient {
  private expiresAt?: string;
  constructor(private cfg: SonarCfg, private token: string, private fetchImpl: Fetch = fetch) {}

  private base(): string { return this.cfg.baseUrl.replace(/\/+$/, ''); }
  private headers(): Record<string, string> { return { Authorization: 'Bearer ' + this.token }; }
  private branch(): string { return this.cfg.branch ? `&branch=${encodeURIComponent(this.cfg.branch)}` : ''; }

  private async get<T>(pathAndQuery: string, retries = 2): Promise<T> {
    const res = await httpJson<T>(this.fetchImpl, this.base() + pathAndQuery, { headers: this.headers(), retries });
    const exp = res.headers['sonarqube-authentication-token-expiration'];
    if (exp) this.expiresAt = exp;
    return res.data;
  }

  async test(): Promise<TestResult> {
    try {
      const v = await this.get<any>('/api/authentication/validate', 0);
      if (v && v.valid === false) return { ok: false, detail: 'The token was rejected.', hint: 'Generate a User-type token in Sonar and store it again.' };
      const c = await this.get<any>(`/api/components/show?component=${encodeURIComponent(this.cfg.projectKey)}${this.branch()}`, 0);
      return { ok: true, detail: `Project ${c?.component?.name ?? this.cfg.projectKey} is visible.`, expiresAt: this.expiresAt };
    } catch (e) {
      let hint: string | undefined;
      if (e instanceof HttpError) {
        if (e.status === 401) hint = 'Check the token. Use a User-type token sent as a Bearer header.';
        if (e.status === 403) hint = 'The token owner needs the Browse permission on the project.';
        if (e.status === 404) hint = 'Check the base URL and project key.';
      }
      return { ok: false, detail: String((e as Error).message), hint, expiresAt: this.expiresAt };
    }
  }

  async fetchAll(): Promise<SonarData> {
    const key = encodeURIComponent(this.cfg.projectKey);
    const warnings: string[] = [];
    let truncated = false;
    const overallRes = await this.get<any>(`/api/measures/component?component=${key}&metricKeys=${MEASURE_KEYS.join(',')}${this.branch()}`);
    const overall = measuresToRecord(overallRes?.component?.measures);

    const directories: SonarDir[] = [];
    for (let p = 1; ; p++) {
      const r = await this.get<any>(`/api/measures/component_tree?component=${key}&qualifiers=DIR&strategy=all&metricKeys=${MEASURE_KEYS.filter((k) => !k.endsWith('_rating') && k !== 'coverage').join(',')}&ps=500&p=${p}${this.branch()}`);
      for (const c of r?.components ?? []) directories.push({ path: componentPath(c.key, c.path), measures: measuresToRecord(c.measures) });
      const total = r?.paging?.total ?? 0;
      if (p * 500 >= total) break;
    }

    const vulnerabilities: SonarIssue[] = [];
    for (let p = 1; ; p++) {
      const r = await this.get<any>(`/api/issues/search?componentKeys=${key}&types=VULNERABILITY&resolved=false&ps=500&p=${p}${this.branch()}`);
      for (const i of r?.issues ?? []) vulnerabilities.push({ path: componentPath(i.component), severity: mapSeverity(i) });
      const total = r?.paging?.total ?? r?.total ?? 0;
      if (p * 500 >= total) break;
      if (p * 500 >= 10000) { truncated = true; warnings.push('Sonar returns at most 10,000 issues; vulnerability counts may be incomplete.'); break; }
    }

    const hotspots: SonarHotspot[] = [];
    try {
      for (let p = 1; ; p++) {
        const r = await this.get<any>(`/api/hotspots/search?projectKey=${key}&status=TO_REVIEW&ps=500&p=${p}${this.branch()}`);
        for (const h of r?.hotspots ?? []) hotspots.push({ path: componentPath(h.component), status: h.status ?? 'TO_REVIEW' });
        const total = r?.paging?.total ?? 0;
        if (p * 500 >= total) break;
      }
    } catch (e) { warnings.push('Hotspots could not be read: ' + (e as Error).message); }

    let gate: string | undefined;
    try {
      const g = await this.get<any>(`/api/qualitygates/project_status?projectKey=${key}${this.branch()}`);
      gate = g?.projectStatus?.status;
    } catch { warnings.push('Quality gate status could not be read.'); }

    return { overall, directories, vulnerabilities, hotspots, gate, expiresAt: this.expiresAt, truncated, warnings };
  }
}
