/** High-confidence secret patterns (invariant 7). Tuned to leave ordinary config values like `TimeoutMs=5000` alone. */
const RULES: { id: string; re: RegExp; ok?: (m: RegExpMatchArray) => boolean }[] = [
  { id: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
  { id: 'openai-anthropic-key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  { id: 'url-credentials', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/gi },
  { id: 'conn-password', re: /\b(?:password|pwd)\s*=\s*[^;\s'"]{4,}/gi },
  // NAME_KEY=value / token: value. Placeholders are skipped; the value must look random:
  // letters+digits from 12 chars, or any single class from 20 chars (pure-alpha / pure-digit keys)
  {
    id: 'secret-assignment',
    re: /\b[A-Za-z0-9_]*(?:api[_-]?key|secret|token|passwd|password|access[_-]?key)\b["']?\s*[:=]\s*["']?(?![$<{%])([A-Za-z0-9_\-+/=.]{12,})/gi,
    ok: (m) => m[1].length >= 20 || (/\d/.test(m[1]) && /[A-Za-z]/.test(m[1])),
  },
];

export interface Finding { rule: string; index: number }

export function scan(text: string): Finding[] {
  const out: Finding[] = [];
  for (const { id, re, ok } of RULES) for (const m of text.matchAll(re)) if (!ok || ok(m)) out.push({ rule: id, index: m.index! });
  return out.sort((a, b) => a.index - b.index);
}

export function redact(text: string): string {
  let t = text;
  for (const { id, re, ok } of RULES) t = t.replace(re, (...a) => (!ok || ok(a.slice(0, -2) as unknown as RegExpMatchArray) ? `[REDACTED:${id}]` : a[0]));
  return t;
}
