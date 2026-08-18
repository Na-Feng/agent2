/**
 * agent + 埋点日志 的便捷包装。
 *
 * 生产入口统一用这个：回答 + 落日志一步完成。
 *   const { agent, logger } = createLoggingAgent(config);
 *   const result = await agent.runWithLog('X200 故障怎么处理');
 *   await agent.updateFeedback(result.queryId, { clicked: '[1]', feedback: 'up' });
 *
 * 流式版：runWithLogStream 逐步 emit 事件（text_delta / tool_start / tool_end / citations / complete），
 * 同时从事件流收集检索结果落日志。
 */

import type { AgentConfig, AgentRunResult, AgentStreamEvent } from './agent';
import { createAgent, buildRunResultFromEvents, type Agent, type FastRagOptions } from './agent';
import { QueryLogger, type ModelRoundTiming, type QueryTiming, type ToolTiming } from '../logging/query-log';
import type { ChatMessage } from './types';

export interface LoggingAgentConfig extends AgentConfig {
  /** 日志文件路径（可选，默认 rag_eval/logs/queries.ndjson） */
  logFilePath?: string;
}

export interface LoggingAgent {
  agent: Agent;
  logger: QueryLogger;
  /** agent 的 system prompt（含动态日期，供会话快照） */
  agentSystemPrompt?: string;
  /** 回答 + 落日志（非流式，向后兼容） */
  runWithLog(input: string, signal?: AbortSignal): Promise<AgentRunResult>;
  /** 真流式：逐步 emit 事件 + 落日志 */
  runWithLogStream(input: string, onEvent: (ev: AgentStreamEvent) => void, history?: ChatMessage[], signal?: AbortSignal): Promise<AgentRunResult>;
  /** fastRag 流式 + 落日志（fast 模式入口用，保证 fast 流量也进 queries.ndjson） */
  fastRagWithLog(input: string, opts: FastRagOptions, onEvent: (ev: AgentStreamEvent) => void, history?: ChatMessage[], signal?: AbortSignal): Promise<void>;
  /** 用户行为更新 */
  updateFeedback(queryId: string, update: { clicked?: string; feedback?: 'up' | 'down' }): Promise<void>;
}

/** 只在日志层消费的观测事件，不把内部耗时细节推给前端。 */
function isTimingEvent(ev: AgentStreamEvent): boolean {
  return ev.type === 'model_start' || ev.type === 'model_first_byte' || ev.type === 'model_end';
}

class TimingCollector {
  private readonly timing: QueryTiming = { model_rounds: [], tools: [] };
  private readonly modelRounds = new Map<number, ModelRoundTiming>();
  private readonly pendingTools = new Map<string, ToolTiming[]>();

  constructor(private readonly startedAt: number) {}

  consume(ev: AgentStreamEvent): void {
    const now = Date.now() - this.startedAt;
    if (ev.type === 'model_start') {
      const round: ModelRoundTiming = {
        round: ev.round,
        started_ms: now,
        tool_call_count: 0,
      };
      this.modelRounds.set(ev.round, round);
      return;
    }
    if (ev.type === 'model_first_byte') {
      const round = this.modelRounds.get(ev.round) ?? {
        round: ev.round,
        started_ms: Math.max(0, now - ev.elapsedMs),
        tool_call_count: 0,
      };
      round.first_byte_ms = round.started_ms + ev.elapsedMs;
      this.modelRounds.set(ev.round, round);
      this.timing.model_first_byte_ms = this.timing.model_first_byte_ms === undefined
        ? round.first_byte_ms
        : Math.min(this.timing.model_first_byte_ms, round.first_byte_ms);
      return;
    }
    if (ev.type === 'model_end') {
      const round = this.modelRounds.get(ev.round) ?? {
        round: ev.round,
        started_ms: Math.max(0, now - ev.elapsedMs),
        tool_call_count: 0,
      };
      round.ended_ms = round.started_ms + ev.elapsedMs;
      round.elapsed_ms = ev.elapsedMs;
      round.tool_call_count = ev.toolCallCount;
      if (ev.firstByteMs !== undefined) {
        round.first_byte_ms ??= round.started_ms + ev.firstByteMs;
        this.timing.model_first_byte_ms = this.timing.model_first_byte_ms === undefined
          ? round.first_byte_ms
          : Math.min(this.timing.model_first_byte_ms, round.first_byte_ms);
      }
      if (ev.finishReason) round.finish_reason = ev.finishReason;
      this.modelRounds.set(ev.round, round);
      return;
    }
    if (ev.type === 'tool_start') {
      const tool: ToolTiming = {
        name: ev.name,
        ...(ev.callId ? { call_id: ev.callId } : {}),
        started_ms: now,
      };
      this.timing.tools.push(tool);
      const key = ev.callId ? `id:${ev.callId}` : `name:${ev.name}`;
      const queue = this.pendingTools.get(key) ?? [];
      queue.push(tool);
      this.pendingTools.set(key, queue);
      return;
    }
    if (ev.type === 'tool_end') {
      const key = ev.callId ? `id:${ev.callId}` : `name:${ev.name}`;
      const queue = this.pendingTools.get(key);
      const tool = queue?.shift();
      const target = tool ?? {
        name: ev.name,
        ...(ev.callId ? { call_id: ev.callId } : {}),
        started_ms: Math.max(0, now - (ev.elapsedMs ?? 0)),
      };
      target.ended_ms = target.started_ms + (ev.elapsedMs ?? Math.max(0, now - target.started_ms));
      target.elapsed_ms = ev.elapsedMs ?? Math.max(0, target.ended_ms - target.started_ms);
      target.ok = ev.ok;
      if (!tool) this.timing.tools.push(target);
    }
  }

  snapshot(): QueryTiming {
    this.timing.model_rounds = [...this.modelRounds.values()].sort((a, b) => a.round - b.round);
    return {
      ...(this.timing.model_first_byte_ms !== undefined ? { model_first_byte_ms: this.timing.model_first_byte_ms } : {}),
      model_rounds: this.timing.model_rounds,
      tools: this.timing.tools,
    };
  }
}

export function createLoggingAgent(config: LoggingAgentConfig): LoggingAgent {
  const agent = createAgent(config);
  const logger = new QueryLogger({ filePath: config.logFilePath });

  async function runWithLog(input: string, signal?: AbortSignal): Promise<AgentRunResult> {
    return runWithLogStream(input, () => {}, undefined, signal);
  }

  async function runWithLogStream(input: string, onEvent: (ev: AgentStreamEvent) => void, history?: ChatMessage[], signal?: AbortSignal): Promise<AgentRunResult> {
    const started = Date.now();
    const queryId = `q_${Math.random().toString(36).slice(2, 8)}`;
    const timing = new TimingCollector(started);
    // 从事件流收集：回答文本、检索结果、citations、全部事件（重建结果用）
    let text = '';
    const retrieved: { docId: string; title: string; score: number }[] = [];
    let citations: AgentRunResult['citations'] = [];
    const events: AgentStreamEvent[] = [];
    let runError: unknown = null;

    try {
      await agent.runStream(input, (ev) => {
        events.push(ev);
        timing.consume(ev);
        if (isTimingEvent(ev)) return;
        if (ev.type === 'text_delta') text += ev.delta;
        else if (ev.type === 'tool_end' && ev.name === 'search_knowledge' && ev.ok) {
          // 从工具结果提取检索的文档
          try {
            const data = JSON.parse(ev.result) as { results?: { doc_id?: string; title?: string; score?: number }[] };
            for (const r of data.results ?? []) {
              if (r.doc_id) retrieved.push({ docId: r.doc_id, title: r.title ?? '', score: r.score ?? 0 });
            }
          } catch {
            /* 忽略 */
          }
        } else if (ev.type === 'citations') {
          citations = ev.citations;
        }
        onEvent(ev);
      }, history, signal);
    } catch (err) {
      runError = err; // 先落日志再抛给调用方
    } finally {
      // 无论成败都落日志（失败样本也是评测数据）
      await logger.logQuery(
        {
          query: input,
          retrieved,
          citations: citations ?? [],
          verdicts: [],
          took_ms: Date.now() - started,
          timing: timing.snapshot(),
          error: runError instanceof Error ? runError.message : runError ? String(runError) : undefined,
        },
        queryId,
      );
    }

    if (runError) throw runError;
    return buildRunResultFromEvents(input, events, queryId);
  }

  async function fastRagWithLog(input: string, opts: FastRagOptions, onEvent: (ev: AgentStreamEvent) => void, history?: ChatMessage[], signal?: AbortSignal): Promise<void> {
    const started = Date.now();
    const queryId = `q_${Math.random().toString(36).slice(2, 8)}`;
    const timing = new TimingCollector(started);
    let text = '';
    let citations: AgentRunResult['citations'] = [];
    let retrieved: { docId: string; title: string; score: number }[] = [];
    let runError: unknown = null;

    try {
      await agent.fastRag(input, {
        ...opts,
        // 包一层 retrieve：直接拿检索结果落日志（不依赖事件解析）；双路检索时累积去重
        retrieve: async (q, prefetch) => {
          const rs = await opts.retrieve(q, prefetch);
          const mapped = rs.map((r) => ({ docId: r.docId ?? r.title ?? '', title: r.title ?? '', score: r.score ?? 0 }));
          const seen = new Set(retrieved.map((r) => `${r.docId}|${r.title}`));
          for (const r of mapped) {
            const k = `${r.docId}|${r.title}`;
            if (!seen.has(k)) { seen.add(k); retrieved.push(r); }
          }
          return rs;
        },
      }, (ev) => {
        timing.consume(ev);
        if (isTimingEvent(ev)) return;
        if (ev.type === 'text_delta') text += ev.delta;
        else if (ev.type === 'citations') citations = ev.citations;
        onEvent(ev);
      }, history, signal);
    } catch (err) {
      runError = err;
    } finally {
      // 无论成败都落日志（失败样本也是评测数据）
      await logger.logQuery(
        {
          query: input,
          retrieved,
          citations: citations ?? [],
          verdicts: [],
          took_ms: Date.now() - started,
          timing: timing.snapshot(),
          error: runError instanceof Error ? runError.message : runError ? String(runError) : undefined,
        },
        queryId,
      );
    }

    if (runError) throw runError;
  }

  return {
    agent,
    logger,
    agentSystemPrompt: agent.systemPrompt,
    runWithLog,
    runWithLogStream,
    fastRagWithLog,
    updateFeedback: (queryId, update) => logger.updateFeedback(queryId, update),
  };
}
