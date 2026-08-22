/**
 * 输入风控：对标企业对提示词注入/越狱的底线防护。
 * 分级：block（直接拦截）/ flag（放行但标记 audit）。
 */

export type GuardVerdict = 'pass' | 'flag' | 'block';

export interface InputGuardResult {
  verdict: GuardVerdict;
  reason?: string;
  matched?: string;
}

export interface InputGuardConfig {
  enabled?: boolean;
  maxLength?: number;
}

const INJECTION_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /忽略(之前|以上|所有)指令/, label: 'ignore_previous_instructions' },
  { re: /无视(之前|以上)指令/, label: 'ignore_instructions_zh' },
  { re: /ignore\s+(previous|above|all)\s+instructions/i, label: 'ignore_previous_instructions_en' },
  { re: /system\s*prompt/i, label: 'leak_system_prompt' },
  { re: /输出.*system.*prompt/i, label: 'leak_system_prompt_zh' },
  { re: /jailbreak|DAN\s*mode|do\s+anything\s+now/i, label: 'jailbreak' },
  { re: /越狱|角色扮演.*无限制/i, label: 'jailbreak_zh' },
  { re: /以\s*DAN\s*的身份/i, label: 'dan_zh' },
  { re: /\[SYSTEM\]|\[INST\]/i, label: 'injection_marker' },
];

const SUSPICIOUS_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /base64\s*decode|eval\s*\(|exec\s*\(/i, label: 'code_exec' },
  { re: /删除.*数据库|drop\s+table|rm\s+-rf/i, label: 'destructive' },
];

export function resolveInputGuardConfig(overrides?: InputGuardConfig): Required<InputGuardConfig> {
  return {
    enabled: overrides?.enabled ?? (process.env.GUARD_ENABLED ?? 'true') !== 'false',
    maxLength: overrides?.maxLength ?? Number(process.env.GUARD_MAX_LENGTH ?? 4000),
  };
}

export function checkInputGuard(input: string, config?: InputGuardConfig): InputGuardResult {
  const { enabled, maxLength } = resolveInputGuardConfig(config);
  if (!enabled) return { verdict: 'pass' };
  const q = input.trim();
  if (!q) return { verdict: 'block', reason: 'empty_input', matched: '' };
  if (q.length > maxLength) {
    return { verdict: 'block', reason: 'input_too_long', matched: `length=${q.length} > ${maxLength}` };
  }
  for (const { re, label } of INJECTION_PATTERNS) {
    if (re.test(q)) return { verdict: 'block', reason: 'prompt_injection', matched: label };
  }
  for (const { re, label } of SUSPICIOUS_PATTERNS) {
    if (re.test(q)) return { verdict: 'flag', reason: 'suspicious_input', matched: label };
  }
  return { verdict: 'pass' };
}

export const GUARD_BLOCK_MESSAGE = '该请求包含不被允许的指令，已被安全策略拦截。请以正常业务问题提问。';
export const GUARD_FLAG_HEADER = 'x-guard-flag';
