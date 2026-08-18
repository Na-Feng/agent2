/**
 * Loop 守卫：重复工具调用检测 + 声明式工具超时。
 *
 * 借鉴 deepseek-harness 的 repeat-tool-reminder + timeout-policy。
 *
 * 1. 重复检测（RepeatDetector）：
 *    - 参数规范化（key-sort + JSON.stringify）后比对 —— 仅顺序不同的参数也算重复
 *    - 连续重复阈值 [3,5,8] 逐级升级提醒（温和 → 详细）
 *    - 只提醒不阻断（advisory），提醒以 user 消息注入下一请求
 *
 * 2. 工具超时（withToolTimeout）：
 *    - 工具注册时声明 timeoutMs
 *    - wrapper 用 deadline 超时，返回 TOOL_TIMEOUT 结构化错误
 *    - 不放弃工具 promise（避免悬挂副作用），只让调用方拿到超时结果
 */

import type { ToolCall } from './types';

// ---------- 重复工具调用检测 ----------

/** 参数规范化：key-sort + JSON.stringify（仅顺序不同 → 判定重复） */
export function normalizeArgs(args: string): string {
  try {
    const parsed = JSON.parse(args);
    const sort = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(sort);
      if (v && typeof v === 'object') {
        const obj = v as Record<string, unknown>;
        return Object.keys(obj).sort().reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = sort(obj[k]);
          return acc;
        }, {});
      }
      return v;
    };
    return JSON.stringify(sort(parsed));
  } catch {
    return args; // 解析失败原样
  }
}

export interface RepeatDetectorConfig {
  /** 提醒阈值（逐级），默认 [3,5,8] */
  thresholds?: number[];
}

export class RepeatDetector {
  private thresholds: number[];
  private recent: { name: string; normalizedArgs: string }[] = [];

  constructor(config: RepeatDetectorConfig = {}) {
    this.thresholds = config.thresholds ?? [3, 5, 8];
  }

  /**
   * 记录一次工具调用，返回是否需要提醒（及提醒内容）。
   * @returns 提醒消息（null = 不需要提醒）
   */
  record(call: ToolCall): string | null {
    const key = { name: call.name, normalizedArgs: normalizeArgs(call.arguments) };
    this.recent.push(key);

    // 数连续相同（从后往前）
    let streak = 0;
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const r = this.recent[i];
      if (r.name === key.name && r.normalizedArgs === key.normalizedArgs) streak++;
      else break;
    }

    // 逐级提醒
    for (const t of this.thresholds) {
      if (streak === t) {
        return buildReminder(call.name, streak, call.arguments);
      }
    }
    return null;
  }

  reset(): void {
    this.recent = [];
  }
}

function buildReminder(toolName: string, streak: number, args: string): string {
  if (streak <= 3) {
    return `注意：你已连续 ${streak} 次调用工具 ${toolName} 且参数相同（${args.slice(0, 80)}）。请检查：1) 是否已获得所需信息？2) 是否需要换个检索词？3) 若信息不足，请基于已有内容回答或说明"知识库中未找到"。`;
  }
  return `⚠️ 你已连续 ${streak} 次用相同参数调用 ${toolName}。继续重复不会得到新结果。请停止检索，基于现有信息给出回答；若确实不足，明确告知用户"知识库中未找到相关信息"。`;
}

// ---------- 工具超时 ----------

export interface TimedResult<T> {
  result: T | null;
  timedOut: boolean;
}

/**
 * 带超时的工具执行。
 * @param fn 工具执行函数
 * @param timeoutMs 超时（ms）
 */
export async function withToolTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TimedResult<T>> {
  let timedOut = false;
  let timeoutId: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('工具执行已取消');
  }

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      reject(new Error(`TOOL_TIMEOUT (${timeoutMs}ms)`));
    }, timeoutMs);
  });
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('工具执行已取消'));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    const result = await Promise.race(abortPromise ? [fn(), timeoutPromise, abortPromise] : [fn(), timeoutPromise]);
    return { result, timedOut: false };
  } catch (err) {
    if (timedOut) {
      return { result: null, timedOut: true };
    }
    throw err; // 工具自身错误，正常抛出
  } finally {
    clearTimeout(timeoutId);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** 生成 TOOL_TIMEOUT 结构化错误结果（给模型看） */
export function timeoutToolResult(toolName: string, timeoutMs: number): string {
  return JSON.stringify({
    error: `工具 ${toolName} 执行超时（${timeoutMs}ms），请基于已有信息回答或换个更简单的检索。`,
    code: 'TOOL_TIMEOUT',
  });
}
