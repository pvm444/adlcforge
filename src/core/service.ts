import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { approve as approveA, askAgain, metrics, recheckStale } from './assumptions';
import { moduleForPath, preflight, type ToolEnv } from './agentTools';
import type { BmadPaths } from './bmad/paths';
import { resolveBmad } from './bmad/paths';
import { MARKER, writeAgentsProposal, writeGapStories, writeKnowledgeBase, writePreflight, writeReleaseRefresh, writeReport, type Delta, type WriteResult } from './bmad/writers';
import type { RuleCandidate } from './candidates';
import { JiraClient, type TestResult } from './connectors/jira';
import { listFiles, gitUser } from './connectors/git';
import { SonarClient } from './connectors/sonar';
import type { Fetch } from './http';
import { runSync, type SyncResult } from './ingest';
import type { LlmClient } from './llm';
import { redactingClient } from './llm';
import { resolveModules } from './modules';
import { buildPack, importAnswers, packToHtml, validateAnswerFile, type ImportResult } from './pack';
import { answerQuestion, generateQuestions, questionForConflict, reassign } from './questions';
import { assess } from './scoring/engine';
import { SECRET_KEYS, Store, type SecretStore } from './store';
import type { Assessment, Assumption, ProjectConfig, Question, UploadRecord } from './types';
import { addUpload, analyseUpload, docsByModule, removeUpload } from './uploads';
import { errMsg } from './util';

export interface ServiceDeps {
  root: string;
  secrets: SecretStore;
  fetchImpl?: Fetch;
  /** Returns a model client, or undefined when model judgments are off. */
  llm?: () => Promise<LlmClient | undefined>;
  settings?: { maxJiraIssues?: number; lookbackDays?: number; redaction?: boolean };
  actor?: () => string;
  onProgress?: (m: string) => void;
}

export class Service {
  readonly store: Store;
  constructor(readonly deps: ServiceDeps) { this.store = new Store(deps.root, deps.actor); }

  async actor(): Promise<string> { return this.deps.actor?.() ?? (await gitUser(this.deps.root)) ?? process.env.USER ?? 'unknown'; }

  async init(projectName?: string): Promise<ProjectConfig> {
    await this.store.ensureLayout();
    const existing = await this.store.readConfig();
    if (existing) return existing;
    const files = await listFiles(this.deps.root);
    const cfg: ProjectConfig = { version: 1, projectName: projectName ?? path.basename(this.deps.root), modules: resolveModules(undefined, files) };
    await this.store.writeConfig(cfg);
    await this.store.audit('init', { modules: cfg.modules.map((m) => m.name) });
    return cfg;
  }

  async config(): Promise<ProjectConfig> {
    const c = await this.store.readConfig();
    if (!c) throw new Error('No adlcforge project here. Run "adlcforge: Initialise project" first.');
    return c;
  }

  async testConnections(): Promise<{ jira?: TestResult; sonar?: TestResult; model?: TestResult }> {
    const cfg = await this.config(); const out: { jira?: TestResult; sonar?: TestResult; model?: TestResult } = {};
    if (cfg.jira) { const t = await this.deps.secrets.get(SECRET_KEYS.jira); out.jira = t ? await new JiraClient(cfg.jira, t, this.deps.fetchImpl).test() : { ok: false, detail: 'No Jira token stored.', hint: 'Run "adlcforge: Connect Jira".' }; }
    if (cfg.sonar) { const t = await this.deps.secrets.get(SECRET_KEYS.sonar); out.sonar = t ? await new SonarClient(cfg.sonar, t, this.deps.fetchImpl).test() : { ok: false, detail: 'No Sonar token stored.', hint: 'Run "adlcforge: Connect Sonar".' }; }
    await this.store.audit('connections.test', { jira: out.jira?.ok, sonar: out.sonar?.ok });
    return out;
  }

  async sync(): Promise<SyncResult> {
    const r = await runSync({ store: this.store, secrets: this.deps.secrets, fetchImpl: this.deps.fetchImpl, lookbackDays: this.deps.settings?.lookbackDays, maxJiraIssues: this.deps.settings?.maxJiraIssues, onProgress: this.deps.onProgress });
    return r;
  }

  private async history(): Promise<number> {
    const files = await this.store.listAssessments();
    return new Set(files.map((f) => f.replace(/\.json$/, '').split('-').pop())).size;
  }

  async assess(opts: { sync?: boolean } = {}): Promise<Assessment> {
    const cfg = await this.config();
    let inputs = await this.store.readInputs();
    if (!inputs || opts.sync) inputs = (await this.sync()).inputs;
    const [assumptions, questions] = [await this.store.readAssumptions(), await this.store.readQuestions()];
    const a = assess(inputs, { config: cfg, assumptions, questions, history: await this.history() });
    await this.store.saveAssessment(a);
    await this.store.audit('assess', { commit: a.commit, level: a.level, overall: a.overall });
    return a;
  }

  async candidates(): Promise<RuleCandidate[]> { return this.store.readJson<RuleCandidate[]>('local/candidates.json', []); }

  async env(): Promise<ToolEnv> {
    const [assessment, assumptions, inputs, cfg] = [await this.store.readLatestAssessment(), await this.store.readAssumptions(), await this.store.readInputs(), await this.store.readConfig()];
    return { assessment, assumptions, modules: inputs?.moduleDefs ?? cfg?.modules ?? [] };
  }

  /** Create questions for gaps a scan cannot answer, plus decision questions for conflicts. Never duplicates. */
  async generateQuestions(): Promise<Question[]> {
    const cfg = await this.config();
    const a = (await this.store.readLatestAssessment()) ?? (await this.assess());
    const inputs = await this.store.readInputs();
    const modules = inputs?.moduleDefs ?? cfg.modules;
    const existing = await this.store.readQuestions();
    const assumptions = await this.store.readAssumptions();
    const uploads = await this.store.readUploads();
    const fresh = generateQuestions({ assessment: a, modules, candidates: await this.candidates(), assumptions, existing, uploadedDocsByModule: docsByModule(uploads) });
    const all = [...existing, ...fresh];
    for (const c of assumptions.filter((x) => x.status === 'conflict')) { const q = questionForConflict(c, modules, all); if (q) { fresh.push(q); all.push(q); } }
    await this.store.writeQuestions(all);
    await this.store.audit('questions.generate', { added: fresh.length });
    return fresh;
  }

  async answer(questionId: string, optionId: string, detail: string | undefined, answeredBy: string): Promise<Assumption> {
    const qs = await this.store.readQuestions(); const i = qs.findIndex((q) => q.id === questionId);
    if (i < 0) throw new Error(`No question ${questionId}.`);
    const inputs = await this.store.readInputs();
    const r = answerQuestion(qs[i], optionId, detail, answeredBy, await this.store.readAssumptions(), inputs?.commit);
    qs[i] = r.question;
    await this.store.writeQuestions(qs); await this.store.writeAssumptions(r.assumptions);
    await this.store.audit('question.answer', { questionId, optionId, answeredBy, assumption: r.assumption.id });
    return r.assumption;
  }

  async reassign(questionId: string, role: string): Promise<void> {
    const qs = await this.store.readQuestions(); const i = qs.findIndex((q) => q.id === questionId);
    if (i < 0) throw new Error(`No question ${questionId}.`);
    qs[i] = reassign(qs[i], role); await this.store.writeQuestions(qs);
    await this.store.audit('question.reassign', { questionId, role });
  }

  async approve(id: string, approver?: string): Promise<Assumption> {
    const by = approver ?? (await this.actor());
    const list = await this.store.readAssumptions(); const i = list.findIndex((a) => a.id === id);
    if (i < 0) throw new Error(`No assumption ${id}.`);
    list[i] = approveA(list[i], by); await this.store.writeAssumptions(list);
    await this.store.audit('assumption.approve', { id, by });
    return list[i];
  }

  async askAgain(id: string): Promise<void> {
    const list = await this.store.readAssumptions(); const i = list.findIndex((a) => a.id === id);
    if (i < 0) throw new Error(`No assumption ${id}.`);
    const qid = list[i].questionId;
    list[i] = askAgain(list[i]); await this.store.writeAssumptions(list);
    if (qid) { const qs = await this.store.readQuestions(); const j = qs.findIndex((q) => q.id === qid); if (j >= 0) { qs[j] = { ...qs[j], status: 'open', answer: undefined }; await this.store.writeQuestions(qs); } }
    await this.store.audit('assumption.ask-again', { id });
  }

  async exportPack(role?: string): Promise<{ jsonPath: string; htmlPath: string; count: number }> {
    const cfg = await this.config();
    const pack = buildPack(await this.store.readQuestions(), cfg.projectName, role);
    const dir = path.join(this.store.dir, 'packs'); await fs.mkdir(dir, { recursive: true });
    const jsonPath = path.join(dir, pack.packId + '.json'); const htmlPath = path.join(dir, pack.packId + '.html');
    await fs.writeFile(jsonPath, JSON.stringify(pack, null, 2)); await fs.writeFile(htmlPath, packToHtml(pack));
    await this.store.audit('pack.export', { packId: pack.packId, role, count: pack.questions.length });
    return { jsonPath, htmlPath, count: pack.questions.length };
  }

  async importAnswerFile(filePath: string): Promise<ImportResult> {
    const file = validateAnswerFile(JSON.parse(await fs.readFile(filePath, 'utf8')));
    const inputs = await this.store.readInputs();
    const r = importAnswers(file, await this.store.readQuestions(), await this.store.readAssumptions(), inputs?.commit);
    await this.store.writeQuestions(r.questions); await this.store.writeAssumptions(r.assumptions);
    await this.store.audit('pack.import', { packId: file.packId, answeredBy: file.answeredBy, applied: r.applied, errors: r.errors.length });
    return r;
  }

  async upload(filePath: string, supplier: string, modules: string[]): Promise<UploadRecord> { return addUpload(this.store, filePath, { supplier, modules }); }
  async removeUpload(id: string): Promise<void> { return removeUpload(this.store, id); }

  async analyse(id: string): Promise<{ record: UploadRecord; newConflicts: Assumption[]; skipped?: string }> {
    const raw = await this.deps.llm?.();
    if (!raw) { const rec = (await this.store.readUploads()).find((u) => u.id === id); if (!rec) throw new Error(`No upload ${id}.`); return { record: rec, newConflicts: [], skipped: 'Model judgments are off. Set adlcforge.model.mode to enable document analysis.' }; }
    const llm = redactingClient(raw, this.deps.settings?.redaction !== false, (n) => { void this.store.audit('model.redaction', n.counts); });
    const r = await analyseUpload(this.store, llm, id, await this.candidates());
    await this.generateQuestions();
    return r;
  }

  async bmadPaths(): Promise<BmadPaths> { return resolveBmad(this.deps.root); }

  private async writeCtx() {
    const assessment = (await this.store.readLatestAssessment()) ?? (await this.assess());
    return { root: this.deps.root, paths: await this.bmadPaths(), commit: assessment.commit, assessment, assumptions: await this.store.readAssumptions(), questions: await this.store.readQuestions(), approvedBy: await this.actor() };
  }

  /** Write approved context into BMAD's configured folders. Only approved items leave the register. */
  async writeBmad(what: ('knowledge' | 'report' | 'stories' | 'agents')[] = ['knowledge', 'report', 'stories', 'agents']): Promise<WriteResult[]> {
    const ctx = await this.writeCtx(); const out: WriteResult[] = [];
    if (what.includes('knowledge')) out.push(...(await writeKnowledgeBase(ctx)));
    if (what.includes('report')) out.push(await writeReport(ctx));
    if (what.includes('stories')) out.push(await writeGapStories(ctx));
    if (what.includes('agents')) out.push(await writeAgentsProposal(ctx));
    await this.store.audit('bmad.write', { results: out.map((r) => `${r.action}:${r.path}`) });
    return out;
  }

  async preflight(storyName: string, paths: string[], write = false): Promise<{ text: string; written?: WriteResult }> {
    const env = await this.env(); const r = preflight(env, paths);
    if (!write) return { text: r.text };
    const ctx = await this.writeCtx();
    return { text: r.text, written: await writePreflight(ctx, storyName, r.modules) };
  }

  /** Per-release refresh: re-sync, re-check stale assumptions, re-assess, compare, write BMAD files. */
  async releaseRefresh(): Promise<{ delta: Delta; assessment: Assessment; written: WriteResult[] }> {
    const prev = await this.store.readLatestAssessment();
    const sync = await this.sync();
    const stale = await recheckStale(await this.store.readAssumptions(), async (p) => { try { return await fs.readFile(path.join(this.deps.root, p), 'utf8'); } catch { return undefined; } }, sync.inputs.commit);
    await this.store.writeAssumptions(stale.list);
    const before = (await this.store.readQuestions()).length;
    const a = await this.assess();
    const fresh = await this.generateQuestions();
    void before;
    const delta: Delta = {
      fromCommit: prev?.commit, toCommit: a.commit, scoreChange: prev ? a.overall - prev.overall : 0,
      levelChanges: prev ? a.modules.flatMap((m) => { const p = prev.modules.find((x) => x.name === m.name); return p && p.level !== m.level ? [{ module: m.name, from: p.level, to: m.level }] : []; }) : [],
      newlyStale: stale.changes.map((c) => `${c.id}: ${c.reason}`), newConflicts: stale.list.filter((x) => x.status === 'conflict').map((x) => `${x.id}: ${x.statement}`), newQuestions: fresh.length,
    };
    const written = await this.writeBmad();
    written.push(await writeReleaseRefresh(await this.writeCtx(), delta));
    await this.store.audit('release.refresh', { ...delta });
    return { delta, assessment: a, written };
  }

  async metrics() { return metrics(await this.store.readAssumptions(), await this.store.readQuestions()); }

  moduleFor(env: ToolEnv, p: string): string | undefined { return moduleForPath(env.modules, p); }
}

export { MARKER, errMsg };
