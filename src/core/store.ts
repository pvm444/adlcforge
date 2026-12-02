import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Assumption, Assessment, AuditEntry, ProjectConfig, ProjectInputs, Question, UploadRecord } from './types';
import { nowIso } from './util';

export const STORE_DIR = '.adlcforge';

/** File-backed store. Reviewable files live in .adlcforge/, sensitive or bulky data in .adlcforge/local/ (git-ignored). */
export class Store {
  readonly dir: string;
  readonly local: string;
  constructor(public readonly root: string, private readonly actor: () => string = () => process.env.USER || process.env.USERNAME || 'unknown') {
    this.dir = path.join(root, STORE_DIR);
    this.local = path.join(this.dir, 'local');
  }

  private p(...parts: string[]): string { return path.join(this.dir, ...parts); }

  async exists(): Promise<boolean> {
    try { await fs.access(this.p('config.json')); return true; } catch { return false; }
  }

  async ensureLayout(): Promise<void> {
    await fs.mkdir(this.local, { recursive: true });
    await fs.mkdir(this.p('assessments'), { recursive: true });
    await fs.mkdir(this.p('proposals'), { recursive: true });
    const gi = this.p('.gitignore');
    try { await fs.access(gi); } catch {
      await fs.writeFile(gi, '# Uploaded documents, raw Jira/Sonar pulls and extracted text can be sensitive.\nlocal/\n*.tmp\n');
    }
  }

  async readJson<T>(rel: string, fallback: T): Promise<T> {
    try { return JSON.parse(await fs.readFile(this.p(rel), 'utf8')) as T; } catch (e: any) {
      if (e && e.code === 'ENOENT') return fallback;
      throw new Error(`Could not read ${rel}: ${e?.message ?? e}`);
    }
  }

  async writeJson(rel: string, data: unknown): Promise<void> {
    const file = this.p(rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await fs.rename(tmp, file);
  }

  readConfig(): Promise<ProjectConfig | undefined> { return this.readJson<ProjectConfig | undefined>('config.json', undefined); }
  writeConfig(c: ProjectConfig): Promise<void> { return this.writeJson('config.json', c); }

  readAssumptions(): Promise<Assumption[]> { return this.readJson<Assumption[]>('assumptions.json', []); }
  writeAssumptions(a: Assumption[]): Promise<void> { return this.writeJson('assumptions.json', a); }

  readQuestions(): Promise<Question[]> { return this.readJson<Question[]>('questions.json', []); }
  writeQuestions(q: Question[]): Promise<void> { return this.writeJson('questions.json', q); }

  readUploads(): Promise<UploadRecord[]> { return this.readJson<UploadRecord[]>('uploads.json', []); }
  writeUploads(u: UploadRecord[]): Promise<void> { return this.writeJson('uploads.json', u); }

  readInputs(): Promise<ProjectInputs | undefined> { return this.readJson<ProjectInputs | undefined>('local/inputs.json', undefined); }
  writeInputs(i: ProjectInputs): Promise<void> { return this.writeJson('local/inputs.json', i); }

  async readLatestAssessment(): Promise<Assessment | undefined> { return this.readJson<Assessment | undefined>('assessment-latest.json', undefined); }

  async saveAssessment(a: Assessment): Promise<void> {
    await this.writeJson('assessment-latest.json', a);
    const stamp = a.assessedAt.replace(/[:.]/g, '-');
    await this.writeJson(`assessments/${stamp}-${a.commit.slice(0, 7)}.json`, a);
  }

  async listAssessments(): Promise<string[]> {
    try { return (await fs.readdir(this.p('assessments'))).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
  }

  async readText(id: string): Promise<string> {
    try { return await fs.readFile(path.join(this.local, 'text', id + '.txt'), 'utf8'); } catch { return ''; }
  }

  async writeText(id: string, text: string): Promise<void> {
    await fs.mkdir(path.join(this.local, 'text'), { recursive: true });
    await fs.writeFile(path.join(this.local, 'text', id + '.txt'), text);
  }

  async copyUpload(id: string, src: string): Promise<string> {
    const dest = path.join(this.local, 'uploads', id, path.basename(src));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    return dest;
  }

  async audit(action: string, detail: Record<string, unknown> = {}): Promise<void> {
    const entry: AuditEntry = { ts: nowIso(), actor: this.actor(), action, detail };
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(this.p('audit.jsonl'), JSON.stringify(entry) + '\n');
  }

  async readAudit(limit = 200): Promise<AuditEntry[]> {
    try {
      const lines = (await fs.readFile(this.p('audit.jsonl'), 'utf8')).split('\n').filter(Boolean);
      return lines.slice(-limit).map((l) => JSON.parse(l) as AuditEntry);
    } catch { return []; }
  }
}

/** Secret storage abstraction: VS Code SecretStorage in the extension, memory in tests. */
export interface SecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemorySecrets implements SecretStore {
  private m = new Map<string, string>();
  async get(k: string) { return this.m.get(k); }
  async set(k: string, v: string) { this.m.set(k, v); }
  async delete(k: string) { this.m.delete(k); }
}

export const SECRET_KEYS = { jira: 'adlcforge.jira.token', sonar: 'adlcforge.sonar.token', model: 'adlcforge.model.apiKey' } as const;
