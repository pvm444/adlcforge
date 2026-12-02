import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { toPosix } from '../util';

const run = promisify(execFile);

export interface CommitLink { hash: string; subject: string; files: string[]; keys: string[] }

export const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__', '.adlcforge', '_bmad', '_bmad-output', '.idea', '.vscode', 'coverage']);

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

export async function isGitRepo(root: string): Promise<boolean> {
  try { await git(root, ['rev-parse', '--is-inside-work-tree']); return true; } catch { return false; }
}

export async function headCommit(root: string): Promise<string> {
  try { return (await git(root, ['rev-parse', 'HEAD'])).trim(); } catch { return 'unknown'; }
}

async function walk(dir: string, root: string, out: string[]): Promise<void> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), root, out); }
    else if (e.isFile()) out.push(toPosix(path.relative(root, path.join(dir, e.name))));
  }
}

/** Tracked files (or a filesystem walk when the folder is not a git repository). */
export async function listFiles(root: string): Promise<string[]> {
  if (await isGitRepo(root)) {
    const out = await git(root, ['ls-files', '-z']);
    return out.split('\0').filter(Boolean).map(toPosix);
  }
  const files: string[] = [];
  await walk(root, root, files);
  return files;
}

export async function commitLinks(root: string, lookbackDays: number): Promise<CommitLink[]> {
  if (!(await isGitRepo(root))) return [];
  let out = '';
  try {
    out = await git(root, ['log', `--since=${lookbackDays}.days`, '--name-only', '--no-merges', '--pretty=format:@@%H%x09%s']);
  } catch { return []; }
  const commits: CommitLink[] = [];
  let cur: CommitLink | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('@@')) {
      const [hash, ...rest] = line.slice(2).split('\t');
      const subject = rest.join('\t');
      cur = { hash, subject, files: [], keys: Array.from(new Set(subject.match(ISSUE_KEY_RE) ?? [])) };
      commits.push(cur);
    } else if (line.trim() && cur) cur.files.push(toPosix(line.trim()));
  }
  return commits;
}

export async function gitUser(root: string): Promise<string | undefined> {
  try { return (await git(root, ['config', 'user.name'])).trim() || undefined; } catch { return undefined; }
}
