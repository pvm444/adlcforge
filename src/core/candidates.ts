import type { Evidence } from './types';
import { lineHash } from './util';

export interface RuleConstant { name: string; value: string; line: number }
export interface RuleCandidate {
  id: string;
  module: string;
  path: string;
  line: number;
  constants: RuleConstant[];
  excerpt: string;
  evidence: Evidence[];
  score: number;
}

const KEYWORDS = ['RETRY', 'RETRIES', 'ATTEMPT', 'TIMEOUT', 'DELAY', 'INTERVAL', 'LIMIT', 'MAX', 'MIN', 'THRESHOLD', 'EXPIR', 'TTL', 'WINDOW', 'ROUND', 'RATE', 'FEE', 'TAX', 'DISCOUNT', 'DAYS', 'HOURS', 'MINUTES', 'QUOTA', 'CAP', 'GRACE', 'BACKOFF', 'PENALTY', 'FLOOR', 'CEILING', 'PRECISION', 'SCALE'];
const NAME_RE = /\b(?:const|final|static|val|var|let|readonly|public|private|protected)?\s*(?:[A-Za-z_<>\[\],.?]+\s+)?([A-Z][A-Z0-9_]{2,})\s*(?::\s*[A-Za-z_<>\[\],. ]+)?\s*(?:=|:)\s*(-?\d+(?:\.\d+)?(?:\s*[*\/+-]\s*\d+(?:\.\d+)?)*|"[^"\n]{1,60}"|'[^'\n]{1,60}')\s*[,;]?\s*(?:\/\/.*|#.*)?$/;

/** Find policy-like constants (limits, delays, thresholds, rounding) in one file's text. */
export function scanFile(module: string, path: string, text: string): RuleCandidate[] {
  const lines = text.split(/\r?\n/);
  const found: (RuleConstant & { kw: number })[] = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) return;
    const m = NAME_RE.exec(line);
    if (!m) return;
    const name = m[1];
    const kw = KEYWORDS.filter((k) => name.includes(k)).length;
    if (!kw) return;
    found.push({ name, value: m[2].trim(), line: i + 1, kw });
  });
  // Group constants that sit within 15 lines of each other into one candidate.
  const groups: (typeof found)[] = [];
  for (const f of found) {
    const g = groups[groups.length - 1];
    if (g && f.line - g[g.length - 1].line <= 15) g.push(f); else groups.push([f]);
  }
  return groups.map((g) => {
    const first = g[0];
    const excerpt = lines.slice(first.line - 1, g[g.length - 1].line).join('\n').slice(0, 400);
    return {
      id: `${module}:${path}:${first.line}`,
      module, path, line: first.line,
      constants: g.map(({ name, value, line }) => ({ name, value, line })),
      excerpt,
      evidence: [{ kind: 'code', ref: `${path}:${first.line}`, path, line: first.line, snippetHash: lineHash(lines[first.line - 1]), excerpt: lines[first.line - 1].trim().slice(0, 200) }],
      score: g.reduce((s, c) => s + c.kw, 0) + g.length * 0.5,
    };
  });
}

/** A candidate counts as documented when a document names one of its words and its value close together. */
export function isDocumented(c: RuleCandidate, docText: string): boolean {
  if (!docText) return false;
  const doc = docText.toLowerCase();
  return c.constants.some((k) => {
    const value = k.value.replace(/["']/g, '').toLowerCase();
    const words = k.name.toLowerCase().split('_').filter((w) => w.length > 2 && !['max', 'min'].includes(w));
    for (const w of words) {
      let idx = doc.indexOf(w);
      while (idx >= 0) {
        const window = doc.slice(Math.max(0, idx - 120), idx + 120);
        if (new RegExp(`(^|[^0-9.])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^0-9]|$)`).test(window)) return true;
        idx = doc.indexOf(w, idx + 1);
      }
    }
    return false;
  });
}

export function humanise(c: RuleCandidate): string {
  return c.constants.map((k) => `${k.name} = ${k.value}`).join(', ');
}
