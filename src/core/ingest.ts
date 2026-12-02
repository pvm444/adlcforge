import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { CommitLink } from './connectors/git';
import { commitLinks, headCommit, listFiles } from './connectors/git';
import type { FileCoverage } from './connectors/coverage';
import { mapCoverage, parseCoverage } from './connectors/coverage';
import { JiraClient, type JiraIssue } from './connectors/jira';
import { SonarClient, type SonarData } from './connectors/sonar';
import { isModuleDoc, isSourcePath, isTestPath, makeModuleResolver, resolveForeignPath, resolveModules } from './modules';
import { scanFile, isDocumented, type RuleCandidate } from './candidates';
import { SECRET_KEYS, type SecretStore, type Store } from './store';
import type { ModuleConfig, ModuleInputs, ProjectConfig, ProjectInputs, SourceStatus, UploadRecord, VulnCounts } from './types';
import { errMsg, nowIso } from './util';
import type { Fetch } from './http';

export interface BuildArgs {
  config: ProjectConfig;
  commit: string;
  files: string[];
  modules: ModuleConfig[];
  commits: CommitLink[];
  jira?: JiraIssue[];
  jiraTruncated?: boolean;
  sonar?: SonarData;
  coverage?: FileCoverage[];
  uploads: UploadRecord[];
  agentsText?: string;
  candidates?: RuleCandidate[];
  warnings?: string[];
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Combine everything pulled from code, git, Jira, Sonar, coverage reports and uploads into per-module inputs. Pure. */
export function buildInputs(a: BuildArgs): ProjectInputs {
  const resolve = makeModuleResolver(a.modules);
  const modules: Record<string, ModuleInputs> = {};
  for (const m of a.modules) modules[m.name] = { testFiles: 0, sourceFiles: 0, moduleDocFiles: 0, uploadedDocs: 0 };

  for (const f of a.files) {
    const mod = resolve(f); if (!mod) continue;
    if (isTestPath(f)) modules[mod].testFiles++;
    else if (isSourcePath(f)) modules[mod].sourceFiles++;
    if (isModuleDoc(f)) modules[mod].moduleDocFiles++;
  }

  // Sonar: sum directories into modules.
  const sonarSums: Record<string, { ncloc: number; ltc: number; unc: number; smells: number; bugs: number; cog: number; dupW: number; dupN: number }> = {};
  if (a.sonar) {
    for (const d of a.sonar.directories) {
      const mod = resolveForeignPath(resolve, d.path); if (!mod) continue;
      const s = (sonarSums[mod] ??= { ncloc: 0, ltc: 0, unc: 0, smells: 0, bugs: 0, cog: 0, dupW: 0, dupN: 0 });
      const mm = d.measures; const n = mm.ncloc ?? 0;
      s.ncloc += n; s.ltc += mm.lines_to_cover ?? 0; s.unc += mm.uncovered_lines ?? 0; s.smells += mm.code_smells ?? 0; s.bugs += mm.bugs ?? 0; s.cog += mm.cognitive_complexity ?? 0;
      if (mm.duplicated_lines_density !== undefined) { s.dupW += mm.duplicated_lines_density * n; s.dupN += n; }
    }
    for (const mod of Object.keys(modules)) {
      modules[mod].vulns = { blocker: 0, critical: 0, major: 0, minor: 0, info: 0 } as VulnCounts;
      modules[mod].hotspotsToReview = 0;
    }
    for (const v of a.sonar.vulnerabilities) { const mod = resolveForeignPath(resolve, v.path); if (mod) modules[mod].vulns![v.severity]++; }
    for (const h of a.sonar.hotspots) { const mod = resolveForeignPath(resolve, h.path); if (mod) modules[mod].hotspotsToReview!++; }
    for (const [mod, s] of Object.entries(sonarSums)) {
      const m = modules[mod];
      m.ncloc = s.ncloc; m.codeSmells = s.smells; m.bugs = s.bugs; m.cognitiveComplexity = s.cog;
      if (s.dupN > 0) m.duplicationPct = s.dupW / s.dupN;
      if (s.ltc > 0) { m.linesToCover = s.ltc; m.uncoveredLines = s.unc; m.coveragePct = (100 * (s.ltc - s.unc)) / s.ltc; }
    }
  }

  // Coverage reports fill modules Sonar did not cover.
  if (a.coverage?.length) {
    const per: Record<string, { lines: number; covered: number }> = {};
    for (const c of mapCoverage(a.coverage, a.files)) {
      const mod = resolveForeignPath(resolve, c.path); if (!mod) continue;
      const p = (per[mod] ??= { lines: 0, covered: 0 }); p.lines += c.lines; p.covered += c.covered;
    }
    for (const [mod, p] of Object.entries(per)) {
      if (modules[mod].coveragePct === undefined && p.lines > 0) { modules[mod].linesToCover = p.lines; modules[mod].uncoveredLines = p.lines - p.covered; modules[mod].coveragePct = (100 * p.covered) / p.lines; }
    }
  }

  // Git: commits and issue keys per module.
  const keysByModule: Record<string, Set<string>> = {};
  for (const c of a.commits) {
    const mods = new Set<string>();
    for (const f of c.files) { const m = resolve(f); if (m) mods.add(m); }
    for (const m of mods) {
      modules[m].commitsTotal = (modules[m].commitsTotal ?? 0) + 1;
      if (c.keys.length) { modules[m].commitsWithIssueKey = (modules[m].commitsWithIssueKey ?? 0) + 1; (keysByModule[m] ??= new Set()); c.keys.forEach((k) => keysByModule[m].add(k)); }
    }
  }
  const allKeys = new Set(a.commits.flatMap((c) => c.keys));

  // Jira: map stories to modules by component or label, or through commits that touched the module.
  if (a.jira) {
    for (const mod of Object.keys(modules)) modules[mod].jira = { issues: 0, withAcceptanceCriteria: 0, withDescription: 0, linkedToCommits: 0 };
    for (const issue of a.jira) {
      if (/^(epic|sub-?task)$/i.test(issue.type)) continue;
      const hits = new Set<string>();
      const tags = [...issue.components, ...issue.labels].map(norm);
      for (const m of a.modules) if (tags.includes(norm(m.name))) hits.add(m.name);
      for (const [mod, keys] of Object.entries(keysByModule)) if (keys.has(issue.key)) hits.add(mod);
      for (const mod of hits) {
        const j = modules[mod].jira!;
        j.issues++;
        if (issue.hasAcceptanceCriteria) j.withAcceptanceCriteria++;
        if (issue.description.trim().length >= 40) j.withDescription++;
        if (allKeys.has(issue.key)) j.linkedToCommits++;
      }
    }
  }

  // Uploaded documents and rule candidates.
  for (const u of a.uploads) for (const mod of u.modules) if (modules[mod] && u.status === 'parsed') modules[mod].uploadedDocs++;
  for (const c of a.candidates ?? []) if (modules[c.module]) modules[c.module].ruleCandidates = (modules[c.module].ruleCandidates ?? 0) + 1;

  const text = a.agentsText ?? '';
  const project = {
    agentsMd: a.files.some((f) => /^(AGENTS|CLAUDE)\.md$/i.test(f)),
    agentsHasCommands: /\b(npm|pnpm|yarn|pytest|mvn|gradle|make|go test|cargo|dotnet|uv run|tox)\b[^\n]{0,40}\b(test|build|run|check|lint)\b/i.test(text),
    bmadBlock: /bmad/i.test(text),
    projectContextFile: a.files.some((f) => /(^|\/)project-context\.md$/i.test(f)),
    sonarGate: a.sonar?.gate,
  };

  const covered = new Set(a.uploads.filter((u) => u.status === 'parsed').flatMap((u) => u.modules));
  const modCount = a.modules.length;
  const withCov = Object.values(modules).filter((m) => m.coveragePct !== undefined).length;
  const sources: SourceStatus[] = [
    { name: 'Code', detail: `Repository at commit ${a.commit.slice(0, 7)}, ${a.files.length} files`, status: 'Ready' },
    { name: 'Functional documents', detail: `${a.uploads.length} files, ${covered.size} of ${modCount} modules covered`, status: a.uploads.length === 0 ? 'Missing' : covered.size === modCount ? 'Ready' : 'Partial' },
    a.config.jira
      ? { name: 'Jira', detail: a.jira ? `${a.jira.length} issues${a.jiraTruncated ? ' (truncated)' : ''}, ${a.commits.filter((c) => c.keys.length).length} commits cite issues` : 'Configured but not synced', status: a.jira ? (a.jiraTruncated ? 'Partial' : 'Ready') : 'Missing' }
      : { name: 'Jira', detail: 'Not connected', status: 'Missing' },
    a.config.sonar
      ? { name: 'Sonar', detail: a.sonar ? `Overall and per-directory measures${a.sonar.truncated ? ' (issue list truncated)' : ''}` : 'Configured but not synced', status: a.sonar ? (a.sonar.truncated ? 'Partial' : 'Ready') : 'Missing' }
      : { name: 'Sonar', detail: 'Not connected', status: 'Missing' },
    { name: 'Coverage report', detail: `${withCov} of ${modCount} modules have line coverage`, status: withCov === modCount && modCount > 0 ? 'Ready' : withCov > 0 ? 'Partial' : 'Missing' },
  ];
  return { commit: a.commit, syncedAt: nowIso(), modules, project, sources, moduleDefs: a.modules };
}

export interface SyncResult { inputs: ProjectInputs; warnings: string[]; candidates: RuleCandidate[] }

export interface SyncDeps { store: Store; secrets: SecretStore; fetchImpl?: Fetch; lookbackDays?: number; maxJiraIssues?: number; onProgress?: (msg: string) => void }

/** Pull code, git, Jira and Sonar and write .adlcforge/local/inputs.json. Network failures degrade to warnings, not crashes. */
export async function runSync(deps: SyncDeps): Promise<SyncResult> {
  const { store, secrets } = deps;
  const root = store.root;
  const cfg = await store.readConfig();
  if (!cfg) throw new Error('No adlcforge project here. Run "adlcforge: Initialise project" first.');
  const say = deps.onProgress ?? (() => {});
  const warnings: string[] = [];

  say('Reading repository');
  const files = await listFiles(root);
  const commit = await headCommit(root);
  const modules = resolveModules(cfg.modules, files);
  const commits = await commitLinks(root, deps.lookbackDays ?? 365);

  let jira: JiraIssue[] | undefined; let jiraTruncated = false;
  if (cfg.jira) {
    const tok = await secrets.get(SECRET_KEYS.jira);
    if (!tok) warnings.push('Jira is configured but no token is stored. Run "adlcforge: Connect Jira".');
    else {
      say('Pulling Jira issues');
      try { const r = await new JiraClient(cfg.jira, tok, deps.fetchImpl).fetchIssues(deps.maxJiraIssues ?? 5000, (n) => say(`Jira: ${n} issues`)); jira = r.issues; jiraTruncated = r.truncated; if (r.truncated) warnings.push('Jira issue list was truncated at the configured maximum.'); }
      catch (e) { warnings.push('Jira sync failed: ' + errMsg(e)); }
    }
  }

  let sonar: SonarData | undefined;
  if (cfg.sonar) {
    const tok = await secrets.get(SECRET_KEYS.sonar);
    if (!tok) warnings.push('Sonar is configured but no token is stored. Run "adlcforge: Connect Sonar".');
    else {
      say('Pulling Sonar measures');
      try { sonar = await new SonarClient(cfg.sonar, tok, deps.fetchImpl).fetchAll(); warnings.push(...sonar.warnings); }
      catch (e) { warnings.push('Sonar sync failed: ' + errMsg(e)); }
    }
  }

  let coverage: FileCoverage[] | undefined;
  for (const rel of cfg.coverageReports ?? []) {
    try { const text = await fs.readFile(path.join(root, rel), 'utf8'); (coverage ??= []).push(...parseCoverage(rel, text)); }
    catch (e) { warnings.push(`Coverage report ${rel}: ${errMsg(e)}`); }
  }

  const uploads = await store.readUploads();
  const docText: Record<string, string> = {};
  for (const u of uploads) { if (u.status !== 'parsed') continue; const t = await store.readText(u.id); for (const m of u.modules) docText[m] = (docText[m] ?? '') + '\n' + t; }

  say('Scanning code for undocumented rules');
  const resolve = makeModuleResolver(modules);
  const candidates: RuleCandidate[] = [];
  for (const f of files) {
    if (!isSourcePath(f)) continue;
    const mod = resolve(f); if (!mod) continue;
    let text: string;
    try { const st = await fs.stat(path.join(root, f)); if (st.size > 400_000) continue; text = await fs.readFile(path.join(root, f), 'utf8'); } catch { continue; }
    for (const c of scanFile(mod, f, text)) if (!isDocumented(c, docText[mod] ?? '')) candidates.push(c);
  }
  // Keep the strongest few per module so questions stay focused.
  const perModule = new Map<string, RuleCandidate[]>();
  for (const c of candidates.sort((x, y) => y.score - x.score)) { const l = perModule.get(c.module) ?? []; if (l.length < 8) { l.push(c); perModule.set(c.module, l); } }
  const kept = [...perModule.values()].flat();

  let agentsText = '';
  for (const f of files.filter((x) => /^(AGENTS|CLAUDE)\.md$/i.test(x))) { try { agentsText += '\n' + (await fs.readFile(path.join(root, f), 'utf8')); } catch { /* ignore */ } }

  const inputs = buildInputs({ config: cfg, commit, files, modules, commits, jira, jiraTruncated, sonar, coverage, uploads, agentsText, candidates: kept, warnings });
  await store.writeInputs(inputs);
  await store.writeJson('local/candidates.json', kept);
  await store.audit('sync', { commit, jira: !!jira, sonar: !!sonar, warnings: warnings.length });
  return { inputs, warnings, candidates: kept };
}
