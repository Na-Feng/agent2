/**
 * 脱敏：对标企业日志合规（PII / 密钥打码）。
 * 在落盘/回显前必经，避免 NDJSON 泄露手机号、身份证、邮箱、API Key。
 */

export interface RedactResult {
  text: string;
  redacted: boolean;
  hits: string[];
}

const RULES: Array<{ name: string; re: RegExp; replacer: (m: string) => string }> = [
  { name: 'phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, replacer: (m) => `${m.slice(0, 3)}****${m.slice(7)}` },
  { name: 'id_card', re: /\b\d{17}[\dXx]\b/g, replacer: () => '******************' },
  { name: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, replacer: (m) => { const [u, d] = m.split('@'); return `${u.slice(0, 2)}***@${d}`; } },
  { name: 'api_key', re: /\b(sk-[A-Za-z0-9_-]{10,}|ms-[A-Za-z0-9_-]{10,})\b/g, replacer: () => '***REDACTED***' },
];

export function redactText(input: string): RedactResult {
  let text = input;
  const hits: string[] = [];
  for (const r of RULES) {
    let matched = false;
    text = text.replace(r.re, (m) => {
      matched = true;
      return r.replacer(m);
    });
    if (matched) hits.push(r.name);
    // reset lastIndex for global
    r.re.lastIndex = 0;
  }
  return { text, redacted: hits.length > 0, hits };
}

export function redactForLog(input: string): string {
  return redactText(input).text;
}
