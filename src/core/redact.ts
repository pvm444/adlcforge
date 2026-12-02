/** Redact personal data and secrets from text before it goes to a model. */

export interface RedactionResult { text: string; counts: Record<string, number> }

function luhn(digits: string): boolean {
  let sum = 0; let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return sum % 10 === 0;
}

const RULES: { name: string; re: RegExp; keep?: (m: string) => boolean; token: string }[] = [
  { name: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, token: '[EMAIL]' },
  { name: 'iban', re: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,3})?\b/g, token: '[IBAN]' },
  { name: 'card', re: /\b(?:\d[ -]?){13,19}\b/g, keep: (m) => !luhn(m.replace(/\D/g, '')), token: '[CARD]' },
  { name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, token: 'Bearer [SECRET]' },
  { name: 'secret', re: /\b(?:api[_-]?key|secret|token|password|passwd|pwd)\s*[:=]\s*["']?[^\s"']{6,}["']?/gi, token: '[SECRET]' },
  { name: 'awskey', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, token: '[SECRET]' },
  { name: 'phone', re: /(?<![\w.])\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?![\w.])/g, keep: (m) => m.replace(/\D/g, '').length < 9, token: '[PHONE]' },
  { name: 'ipv4', re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, token: '[IP]' },
];

export function redact(input: string): RedactionResult {
  const counts: Record<string, number> = {};
  let text = input;
  for (const rule of RULES) {
    text = text.replace(rule.re, (m) => {
      if (rule.keep && rule.keep(m)) return m;
      counts[rule.name] = (counts[rule.name] ?? 0) + 1;
      return rule.token;
    });
  }
  return { text, counts };
}
