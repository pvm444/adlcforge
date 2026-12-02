import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { RuleCandidate } from './candidates';
import { extractText } from './connectors/parsers';
import { analyseDocument } from './judgments';
import type { LlmClient } from './llm';
import type { Store } from './store';
import type { Assumption, UploadRecord } from './types';
import { nowIso, sha256 } from './util';
import { nextId } from './assumptions';

export interface AddUploadOpts { supplier: string; modules: string[] }

/** Copy a file into the store, extract its text and index it. The same bytes are never stored twice. */
export async function addUpload(store: Store, filePath: string, opts: AddUploadOpts): Promise<UploadRecord> {
  const buf = await fs.readFile(filePath);
  const hash = sha256(buf);
  const uploads = await store.readUploads();
  const dup = uploads.find((u) => u.sha256 === hash);
  if (dup) {
    dup.supplier = opts.supplier || dup.supplier;
    dup.modules = Array.from(new Set([...dup.modules, ...opts.modules]));
    await store.writeUploads(uploads);
    await store.audit('upload.update', { id: dup.id, name: dup.name, modules: dup.modules });
    return dup;
  }
  const name = path.basename(filePath);
  const id = 'U-' + hash.slice(0, 8);
  const parsed = await extractText(name, buf);
  await store.copyUpload(id, filePath);
  if (parsed.status === 'parsed') await store.writeText(id, parsed.text);
  const rec: UploadRecord = { id, name, supplier: opts.supplier, modules: opts.modules, addedAt: nowIso(), sha256: hash, bytes: buf.length, chars: parsed.text.length, status: parsed.status, error: parsed.error, findings: [] };
  uploads.push(rec);
  await store.writeUploads(uploads);
  await store.audit('upload.add', { id, name, supplier: opts.supplier, modules: opts.modules, status: parsed.status });
  return rec;
}

export async function removeUpload(store: Store, id: string): Promise<void> {
  const uploads = await store.readUploads();
  await store.writeUploads(uploads.filter((u) => u.id !== id));
  await store.audit('upload.remove', { id });
}

export function docsByModule(uploads: UploadRecord[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const u of uploads) if (u.status === 'parsed') for (const m of u.modules) out[m] = (out[m] ?? 0) + 1;
  return out;
}

/** Run the model over one upload. Conflicts become assumptions in status "conflict"; nothing is approved here. */
export async function analyseUpload(store: Store, llm: LlmClient, id: string, candidates: RuleCandidate[]): Promise<{ record: UploadRecord; newConflicts: Assumption[] }> {
  const uploads = await store.readUploads();
  const rec = uploads.find((u) => u.id === id);
  if (!rec) throw new Error(`No upload ${id}.`);
  if (rec.status !== 'parsed') throw new Error(`${rec.name} could not be read, so it cannot be analysed.`);
  const text = await store.readText(id);
  const { findings, conflicts } = await analyseDocument(llm, rec.name, text, rec.modules, candidates);
  rec.findings = findings; rec.analysedAt = nowIso();
  const assumptions = await store.readAssumptions();
  const created: Assumption[] = [];
  for (const c of conflicts) {
    const dup = assumptions.find((a) => a.status === 'conflict' && a.module === c.module && a.statement === c.statement);
    if (dup) continue;
    const a: Assumption = { ...c, id: nextId(assumptions) };
    assumptions.push(a); created.push(a);
  }
  await store.writeUploads(uploads);
  await store.writeAssumptions(assumptions);
  await store.audit('upload.analyse', { id, findings: findings.length, conflicts: created.length });
  return { record: rec, newConflicts: created };
}
