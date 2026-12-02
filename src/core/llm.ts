import { redact } from './redact';
import { httpJson, type Fetch } from './http';

export interface LlmClient {
  /** Returns the model's text. Throws on failure. */
  complete(system: string, user: string): Promise<string>;
}

export interface RedactionNote { counts: Record<string, number> }

/** Wrap a client so everything sent is redacted first and the redaction counts are reported. */
export function redactingClient(inner: LlmClient, enabled: boolean, onRedact?: (n: RedactionNote) => void): LlmClient {
  if (!enabled) return inner;
  return {
    async complete(system, user) {
      const s = redact(system); const u = redact(user);
      const counts: Record<string, number> = { ...s.counts };
      for (const [k, v] of Object.entries(u.counts)) counts[k] = (counts[k] ?? 0) + v;
      if (Object.keys(counts).length) onRedact?.({ counts });
      return inner.complete(s.text, u.text);
    },
  };
}

/** OpenAI-compatible chat completions endpoint you control. */
export function endpointClient(baseUrl: string, model: string, apiKey: string, fetchImpl: Fetch = fetch): LlmClient {
  return {
    async complete(system, user) {
      const res = await httpJson<any>(fetchImpl, baseUrl.replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + apiKey },
        body: { model, temperature: 0, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] },
        timeoutMs: 120000,
      });
      const text = res.data?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new Error('The model endpoint returned no text.');
      return text;
    },
  };
}

/** Extract the first JSON value from a model reply, tolerating code fences and chatter. */
export function parseJsonLoose<T>(text: string): T | undefined {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [fenced?.[1], text];
  for (const c of candidates) {
    if (!c) continue;
    const start = c.search(/[\[{]/);
    if (start < 0) continue;
    for (let end = c.length; end > start; end--) {
      const ch = c[end - 1];
      if (ch !== ']' && ch !== '}') continue;
      try { return JSON.parse(c.slice(start, end)) as T; } catch { /* keep shrinking */ }
    }
  }
  return undefined;
}
