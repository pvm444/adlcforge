import { createHash } from 'node:crypto';

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const lineHash = (line: string): string => sha256(line.trim().replace(/\s+/g, ' ')).slice(0, 16);
export const nowIso = (): string => new Date().toISOString();
export const clamp = (n: number, lo = 0, hi = 100): number => Math.max(lo, Math.min(hi, n));
export const round = (n: number, d = 0): number => { const f = 10 ** d; return Math.round(n * f) / f; };

export function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

/** Convert a simple glob (**, *, ?) or a plain prefix into a matcher over posix relative paths. */
export function pathMatcher(pattern: string): (p: string) => boolean {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (norm === '' || norm === '.') return () => true;
  if (!/[*?]/.test(norm)) {
    const prefix = norm.replace(/\/+$/, '');
    return (p) => p === prefix || p.startsWith(prefix + '/');
  }
  const re = norm
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0002')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '(?:.*/)?')
    .replace(/\u0002/g, '.*');
  const rx = new RegExp('^' + re + '(?:/.*)?$');
  return (p) => rx.test(p);
}

export function toPosix(p: string): string { return p.replace(/\\/g, '/'); }

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'item';
}

export function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }

/** Tokens must not cross the network unencrypted. http is accepted only for a local server. */
export function isSafeUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
}
