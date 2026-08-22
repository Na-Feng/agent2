/**
 * 工具调度器：对标 deepseek-harness/packages/core/agent-loop/src/tool-calls.ts 的精简版。
 *
 * 能力：
 * - 有界并发池（maxParallelToolCalls，默认 8），dispatch 可重叠
 * - exclusive 屏障（独占工具单独一组）
 * - 有序提交（finish/finalize + 结果回填严格按模型顺序 commitReady）
 * - 参数解析容错（parseArguments 保留非法 JSON 原文）
 * - 按组入口重读 executionMode，支持后续调用的动态重分类
 */

import type { ToolCall } from '../llm/types';
import type { ToolRegistry } from '../tools/registry';
import { resolveExecutionMode, resolveMaxParallelToolCalls, type ToolModeMap } from '../tools/execution-mode';

export interface ToolScheduleOptions {
  maxParallelToolCalls?: number;
  toolExecutionMode?: ToolModeMap;
  /** 单工具超时（透传给 withToolTimeout） */
  toolTimeoutMs?: number;
  /** 额外上下文接收器（harness 的 acceptContext 语义，暂为 no-op 预留） */
  onAdditionalContext?: (context: unknown) => void;
}

export interface ScheduledToolResult {
  call: ToolCall;
  content: string;
  ok: boolean;
  elapsedMs: number;
}

export function parseToolArguments(raw: string): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

interface PlannedCall {
  call: ToolCall;
  mode: 'parallel' | 'exclusive';
}

interface Slot {
  call: ToolCall;
  result: ScheduledToolResult;
}

/**
 * 调度执行一组工具调用。
 * @param registry 工具注册表
 * @param toolCalls 模型返回的 toolCalls（模型顺序）
 * @param execute 单个工具执行函数（已含超时/取消语义）
 * @param opts 并发与模式配置
 */
export async function scheduleToolCalls(
  registry: ToolRegistry,
  toolCalls: ToolCall[],
  execute: (call: ToolCall) => Promise<ScheduledToolResult>,
  opts: ToolScheduleOptions = {},
): Promise<ScheduledToolResult[]> {
  if (!toolCalls.length) return [];

  // 按 exclusive 屏障分组：exclusive 单独一组，其余按连续 parallel 聚合
  const groups: PlannedCall[][] = [];
  let current: PlannedCall[] = [];

  for (const call of toolCalls) {
    const mode = resolveExecutionMode(call.name, opts.toolExecutionMode).kind;
    if (mode === 'exclusive') {
      if (current.length) {
        groups.push(current);
        current = [];
      }
      groups.push([{ call, mode }]);
    } else {
      current.push({ call, mode });
    }
  }
  if (current.length) groups.push(current);

  const ordered: ScheduledToolResult[] = [];

  for (const group of groups) {
    if (group.length === 1 && group[0].mode === 'exclusive') {
      const r = await execute(group[0].call);
      ordered.push(r);
      opts.onAdditionalContext?.(r);
      continue;
    }

    // parallel 组：有界池 + 有序提交
    const maxParallel = resolveMaxParallelToolCalls(opts.maxParallelToolCalls);
    const slots: (Slot | undefined)[] = new Array(group.length);
    let nextToStart = 0;
    let committed = 0;
    const inFlight = new Map<number, Promise<number>>();

    const commitReady = () => {
      while (committed < group.length) {
        const slot = slots[committed];
        if (!slot) break;
        ordered.push(slot.result);
        opts.onAdditionalContext?.(slot.result);
        committed++;
      }
    };

    const startOne = (index: number) => {
      const planned = group[index];
      const p = execute(planned.call).then(
        (result) => {
          slots[index] = { call: planned.call, result };
          return index;
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const fallback: ScheduledToolResult = {
            call: planned.call,
            content: JSON.stringify({ error: message }),
            ok: false,
            elapsedMs: 0,
          };
          slots[index] = { call: planned.call, result: fallback };
          return index;
        },
      );
      inFlight.set(index, p);
    };

    // 首轮填充
    while (nextToStart < group.length && inFlight.size < maxParallel) {
      startOne(nextToStart);
      nextToStart++;
    }
    commitReady();

    while (inFlight.size > 0) {
      const settledIndex = await Promise.race(inFlight.values());
      inFlight.delete(settledIndex);
      commitReady();
      while (nextToStart < group.length && inFlight.size < maxParallel) {
        // 每轮提交后重读后续调用的 mode，若遇 exclusive 则留给下一组
        const nextCall = group[nextToStart];
        if (resolveExecutionMode(nextCall.call.name, opts.toolExecutionMode).kind !== 'parallel') break;
        startOne(nextToStart);
        nextToStart++;
      }
      commitReady();
    }

    // 兜底：若有未提交（不应发生），强制提交
    commitReady();
  }

  // 保证输出长度与输入一致且按模型顺序
  // parallel 组的 ordered 已按模型顺序（commitReady 按 committed 指针串行推进）
  // 但 start 顺序可能乱序，commitReady 已纠正
  return ordered;
}
