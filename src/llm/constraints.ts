/**
 * Agent 全局超时 + 工具失败止损。
 *
 * 生产级约束（对齐成熟 agent 产品）：
 *   1. 全局超时：整个 agent 调用超过 timeoutMs（默认 60s）→ 中断，返回"响应超时"
 *   2. 失败止损：工具连续失败 >= maxConsecutiveFails（默认 3）→ 停止尝试，基于已有信息回答
 *
 * 用法：agent 创建时传 config（timeoutMs / maxConsecutiveFails），
 * fastRag 和 runStream 内部用 withTimeout 包裹 + 计数失败。
 */

import type { ChatProvider } from './provider';
import type { AgentStreamEvent } from './agent';

export interface AgentConstraints {
  /** 全局超时 ms，默认 60000 */
  timeoutMs?: number;
  /** 工具连续失败止损阈值，默认 3 */
  maxConsecutiveFails?: number;
}

/**
 * 带超时执行一个函数。
 * 超时后立即中断（不等 fn 完成），返回超时错误事件。
 */
export async function withAgentTimeout(
  timeoutMs: number,
  onEvent: (ev: AgentStreamEvent) => void,
  fn: (signal: AbortSignal) => Promise<void>,
  parentSignal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  let timedOut = false;
  let parentAborted = false;
  const abortFromParent = () => {
    parentAborted = true;
    controller.abort(parentSignal?.reason);
  };

  if (parentSignal?.aborted) {
    abortFromParent();
  } else {
    parentSignal?.addEventListener('abort', abortFromParent, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    onEvent({ type: 'error', message: `响应超时（超过 ${timeoutMs / 1000}s），请稍后重试或简化问题。` });
  }, timeoutMs);
  try {
    await fn(controller.signal);
  } catch (err) {
    // 超时已处理（发了 error 事件），这里忽略 fn 后续错误
    // 客户端主动断开时同样停止向上抛出，避免服务端重复记录已取消请求。
    if (!timedOut && !parentAborted) throw err;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abortFromParent);
  }
}

/** 失败止损跟踪器：连续失败计数，达到阈值触发止损 */
export class FailureTracker {
  private consecutive = 0;
  readonly maxFails: number;

  constructor(maxFails: number) {
    this.maxFails = maxFails;
  }

  /** 记录一次工具结果，返回是否应止损 */
  record(ok: boolean): boolean {
    this.consecutive = ok ? 0 : this.consecutive + 1;
    return this.consecutive >= this.maxFails;
  }

  /** 生成止损提示（注入给模型） */
  stopPrompt(): string {
    return '检测到连续多次工具调用失败。请停止尝试调用工具，基于你已有的信息回答；如果信息不足，明确说"未能获取到准确信息，建议稍后重试或通过其他渠道查询"。';
  }
}

/** 是否需要中断（超时信号） */
export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export type { ChatProvider };
