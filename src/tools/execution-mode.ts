/**
 * 工具执行模式：对标 deepseek-harness 的 ToolExecutionMode。
 *
 * - parallel: 可与其他工具并发（默认）
 * - exclusive: 独占屏障，必须单独一轮执行
 *
 * 通过 AgentConfig.toolExecutionMode 显式配置，默认全部 parallel。
 * 后续可按工具名将副作用操作（如写库）设为 exclusive。
 */

export type ToolExecutionModeKind = 'parallel' | 'exclusive';

export interface ToolExecutionMode {
  kind: ToolExecutionModeKind;
}

export type ToolModeMap = Record<string, ToolExecutionModeKind>;

export function resolveExecutionMode(
  toolName: string,
  modeMap?: ToolModeMap,
): ToolExecutionMode {
  const kind = modeMap?.[toolName] ?? 'parallel';
  return { kind };
}

/** 默认并发上限：对齐 harness DEFAULT_MAX_PARALLEL_TOOL_CALLS=10，本项目保守取 8 */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8;

export function resolveMaxParallelToolCalls(
  configured?: number,
): number {
  const raw = configured ?? Number(process.env.AGENT_MAX_PARALLEL_TOOL_CALLS ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS);
  const n = Math.trunc(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  return n;
}
