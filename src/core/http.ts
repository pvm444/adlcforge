import { sleep } from './util';

export interface HttpOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  /** Retries on 429 and 5xx. */
  retries?: number;
  timeoutMs?: number;
}

export interface HttpResult<T> { status: number; headers: Record<string, string>; data: T }

export class HttpError extends Error {
  constructor(public status: number, public url: string, public bodyText: string) {
    super(`HTTP ${status} from ${url}${bodyText ? ': ' + bodyText.slice(0, 200) : ''}`);
  }
}

export type Fetch = typeof fetch;

/** JSON request with retry on 429/5xx and a timeout. Never logs headers (they carry credentials). */
export async function httpJson<T>(fetchImpl: Fetch, url: string, opts: HttpOptions = {}): Promise<HttpResult<T>> {
  const retries = opts.retries ?? 2;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30000);
    try {
      const res = await fetchImpl(url, {
        method: opts.method ?? 'GET',
        headers: { Accept: 'application/json', ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...opts.headers },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
      });
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const ra = Number(headers['retry-after']);
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : 300 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new HttpError(res.status, url, text);
      return { status: res.status, headers, data: (text ? JSON.parse(text) : undefined) as T };
    } catch (e) {
      lastErr = e;
      if (e instanceof HttpError) throw e;
      if (attempt >= retries) break;
      await sleep(300 * 2 ** attempt);
    } finally { clearTimeout(timer); }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
