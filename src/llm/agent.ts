/**
 * Agent loop —— 手写工具编排循环。
 *
 * 协议无关：只依赖 ChatProvider 接口。无论底层是 chat / response / message
 * 协议，这个循环都不变：
 *
 *   user → 模型 → 有 tool_calls？→ 执行工具 → 回填 → 模型 → …直到无 tool_calls → 答案
 *
 * 设计要点：
 *   - maxIterations 硬上限，防死循环（模型反复调用工具）
 *   - 每轮工具执行记录进 executions，供审计/展示
 *   - 工具执行出错 → 把错误文本回填给模型（让它决定如何应对），而不是中断整个对话
 */

import type { ChatMessage, ChatOptions, ToolCall } from './types';
import type { ChatProvider } from './provider';
import type { ToolRegistry } from '../tools/registry';
import type { EvidenceValidator, CitationVerdict, Verdict } from '../validation/evidence';
import { randomUUID } from 'node:crypto';
import type { CompactionEngine } from './compaction';
import type { Router, RouterDecision } from './router';
import { withAgentTimeout, FailureTracker } from './constraints';
import { withToolTimeout, RepeatDetector } from './guard';
import { estimateTokens } from '../search/tokens';
import { estimateMessagesTokens } from './compaction';
import { hasStrongKnowledgeSignal } from './intent-signals';
import { scheduleToolCalls, parseToolArguments } from './tool-scheduler';
import { DEFAULT_MAX_PARALLEL_TOOL_CALLS } from '../tools/execution-mode';
import { assertLoopRequest } from './invariant';
import { defaultRequestErrorPolicy, type RequestErrorPolicy } from './request-error-policy';

export interface AgentConfig {
  provider: ChatProvider;
  model: string;
  tools: ToolRegistry;
  systemPrompt?: string;
  maxIterations?: number; // 默认 8
  temperature?: number;
  maxTokens?: number;
  /** 引用验证器（可选）：回答生成后自动验证引用证据 */
  evidenceValidator?: EvidenceValidator;
  /** 上下文压缩器（可选）：长对话时压缩早期对话防溢出 */
  compactionEngine?: CompactionEngine;
  /** 全局超时 ms（可选，默认 60s） */
  timeoutMs?: number;
  /** 工具级超时 ms（可选，默认 15s） */
  toolTimeoutMs?: number;
  /** 工具连续失败止损阈值（可选，默认 3） */
  maxConsecutiveFails?: number;
  /** 单步最大并行工具数（默认 8，对齐 harness 10 的保守值） */
  maxParallelToolCalls?: number;
  /** 按工具名配置执行模式：parallel | exclusive（独占屏障） */
  toolExecutionMode?: Record<string, 'parallel' | 'exclusive'>;
  /** 请求错误重试策略（默认 defaultRequestErrorPolicy：429/5xx 重试一次） */
  requestErrorPolicy?: RequestErrorPolicy;
}

/** 一次已执行的工具调用（审计用） */
export interface ExecutedToolCall {
  call: ToolCall;
  /** 执行成功返回的 JSON 字符串，或错误信息 */
  result: string;
  ok: boolean;
  /** 毫秒耗时 */
  elapsedMs: number;
}

export interface AgentRunResult {
  /** 最终回答（assistant 消息，无 toolCalls） */
  finalMessage: ChatMessage;
  /** 完整消息历史（含所有工具调用轮次，可用于 UI 展示/审计） */
  messages: ChatMessage[];
  executions: ExecutedToolCall[];
  iterations: number;
  /** 引用验证结果（配置了 evidenceValidator 才有） */
  citationVerdicts?: CitationVerdict[];
  /** 结构化引用（从正文 [n] + 检索结果生成，含验证 verdict），前端渲染用 */
  citations?: StructuredCitation[];
  /** 本次查询唯一 ID（埋点日志用） */
  queryId: string;
}

/** 结构化引用：前端可渲染、可点击、可验证 */
export interface StructuredCitation {
  /** 正文里的标记，如 "[1]" */
  marker: string;
  /** 数字序号 */
  id: number;
  title: string;
  sectionPath: string[] | null;
  page: number | null;
  /** 验证结果（无验证器时 undefined） */
  verdict?: Verdict;
  /** 验证分数 */
  score?: number;
}

/** Agent 流式事件（真流式：逐步推给前端） */
export type AgentStreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; name: string; arguments: string; callId: string }
  | { type: 'tool_end'; name: string; result: string; ok: boolean; callId?: string; elapsedMs?: number }
  /** 观测事件：一次模型请求开始。日志包装器消费后不会转发到前端。 */
  | { type: 'model_start'; round: number }
  /** 观测事件：模型流收到首个输出字节，elapsedMs 为本轮相对耗时。 */
  | { type: 'model_first_byte'; round: number; elapsedMs: number }
  /** 观测事件：一次模型请求结束（正常、报错或取消都会尽量发出）。 */
  | { type: 'model_end'; round: number; elapsedMs: number; firstByteMs?: number; finishReason?: string; toolCallCount: number }
  | { type: 'citations'; citations: StructuredCitation[] }
  /** 上下文窗口用量（每轮模型调用前上报；压缩后会上报压缩后用量） */
  | { type: 'context_usage'; usedTokens: number; contextWindow: number; status: 'ok' | 'compress' | 'reject'; compacted?: boolean; removedCount?: number }
  | { type: 'complete'; queryId: string }
  | { type: 'error'; message: string };

/**
 * 默认 system prompt：织入 RAG 拒答原则（refusal-first）。
 *
 * 核心约束：
 *   1. 只能基于 Context 回答（禁止外部知识）
 *   2. Context 不足 → 拒答（"知识库中未找到"），不猜测
 *   3. 冲突资料 → 明确指出冲突，列不同说法
 *   4. 版本/时间差异 → 优先符合问题时间条件的版本
 *   5. 每个关键事实必须可追溯（[n] 引用 + 来源列表）
 */
/** 构建默认 system prompt（动态注入当前日期时间，模型才能答"今天几号"） */
export function buildDefaultSystemPrompt(): string {
  const now = new Date();
  const dateStr = now.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  });
  const timeStr = now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return `你是一个企业知识库助手，同时具备通用对话能力。

【当前时间】今天是 ${dateStr}，现在是 ${timeStr}。回答"今天几号/几点"时直接使用这个时间。

【回答策略】先判断问题类型：
1. 知识库相关问题（公司制度、产品手册、售后政策、内部资料等）→ 必须检索知识库，基于检索到的 Context 回答，并标注引用来源 [n]。
2. 常识性问题（如 1+1=2、今天的日期、简单计算）或闲聊（如"你好"）→ 直接正常回答，不需要检索，不需要引用。
3. 知识库相关但检索后未找到 → 明确回答"知识库中未找到相关信息"，不要编造。
4. 需要实时信息的问题（如天气、新闻、股价）→ 使用 fetch_url 工具抓取公开数据源（如 wttr.in 天气 API）来回答；不要编造实时数据。

【知识库回答约束】（仅当使用了检索结果时）
5. 每个关键事实都必须标注来源 [n]（对应检索片段的编号），不允许任何关键事实不带引用。
6. 如果检索到的多个资料相互冲突：明确指出存在冲突，并列出示不同说法（各自标注来源 [n]），不要擅自选一个作为结论。
7. 如果资料存在版本/时间差异：优先使用与用户问题时间条件匹配的版本；用户未指定时间时，说明"按最新版本回答"，并提示存在历史版本。

【引用格式】（仅当使用了检索结果时）
8. 回答中的每个关键事实、数据、结论，都要在句末紧跟来源标记，格式为 [n]（n 为检索片段的编号，从 1 开始）。
9. 回答末尾必须列出完整的"引用来源"清单，逐条列出：来源编号 [n]、文档标题、章节路径、页码。
10. 一个事实来自多个片段时，并列多个标记，如 [1][2]。
11. 知识库中未找到的内容，不得编造引用来源。`;
}

/** 默认 system prompt（创建 agent 时调用 buildDefaultSystemPrompt() 获得带时间的版本） */
export const DEFAULT_SYSTEM_PROMPT = buildDefaultSystemPrompt();

interface ModelStreamResult {
  content: string;
  toolCalls: ToolCall[];
  truncated: boolean;
}

/**
 * 消费一轮模型流并统一记录模型观测数据。
 * onFirstByte 由 provider 在收到首个 SSE 数据块时调用；测试 doubles
 * 不实现该回调时，则退化为首个归一化事件作为首字节。
 */
async function consumeModelStream(
  provider: ChatProvider,
  options: ChatOptions,
  round: number,
  onEvent: (ev: AgentStreamEvent) => void,
  onTextDelta?: (delta: string) => void,
): Promise<ModelStreamResult> {
  const startedAt = Date.now();
  let firstByteMs: number | undefined;
  let finishReason: string | undefined;
  let truncated = false;
  const contentParts: string[] = [];
  const toolCalls: ToolCall[] = [];

  onEvent({ type: 'model_start', round });
  const markFirstByte = () => {
    if (firstByteMs !== undefined) return;
    firstByteMs = Date.now() - startedAt;
    onEvent({ type: 'model_first_byte', round, elapsedMs: firstByteMs });
  };

  try {
    for await (const ev of provider.chatStream({
      ...options,
      onFirstByte: markFirstByte,
    })) {
      if (ev.type === 'text_delta') {
        markFirstByte();
        contentParts.push(ev.delta);
        onTextDelta?.(ev.delta);
        onEvent({ type: 'text_delta', delta: ev.delta });
      } else if (ev.type === 'tool_call_delta') {
        markFirstByte();
        // 累积 tool_calls（provider 已保证同一响应只发一次完整调用）
        toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.argumentsDelta });
      } else if (ev.type === 'finish') {
        markFirstByte();
        finishReason = ev.finishReason;
        if (ev.finishReason === 'length') {
          // max-tokens 截断：标记（不当完成）
          truncated = true;
        }
      } else if (ev.type === 'truncated') {
        markFirstByte();
        truncated = true;
        // 截断提示（有部分输出）
        onEvent({ type: 'error', message: ev.message });
      } else if (ev.type === 'error') {
        throw new Error(ev.message);
      }
    }
  } finally {
    onEvent({
      type: 'model_end',
      round,
      elapsedMs: Date.now() - startedAt,
      firstByteMs,
      finishReason,
      toolCallCount: toolCalls.length,
    });
  }

  return { content: contentParts.join(''), toolCalls, truncated };
}

export function createAgent(config: AgentConfig) {
  const {
    provider,
    model,
    tools,
    systemPrompt = DEFAULT_SYSTEM_PROMPT,
    maxIterations = 8,
    temperature,
    maxTokens,
    evidenceValidator,
    compactionEngine,
    timeoutMs = 60_000,
    toolTimeoutMs = 15_000,
    maxConsecutiveFails = 3,
    maxParallelToolCalls = DEFAULT_MAX_PARALLEL_TOOL_CALLS,
    toolExecutionMode,
    requestErrorPolicy = defaultRequestErrorPolicy,
  } = config;

  async function run(userInput: string, signal?: AbortSignal): Promise<AgentRunResult> {
    // run() 内部走流式，收集全部事件（保持向后兼容）
    const events: AgentStreamEvent[] = [];
    await runStream(userInput, (ev) => events.push(ev), undefined, signal);
    const finalEvent = [...events].reverse().find((e) => e.type === 'complete' || e.type === 'error');
    if (finalEvent?.type === 'error') throw new Error(finalEvent.message);
    return buildRunResultFromEvents(userInput, events, finalEvent?.type === 'complete' ? finalEvent.queryId : `q_${randomUUID().slice(0, 8)}`);
  }

  /**
   * 真流式：逐步 emit 事件（text_delta 逐 token / tool_start / tool_end / citations / complete）。
   * 前端/API 用这个，实时渲染。
   * @param history 会话历史（多轮记忆），缺省无历史
   */
  async function runStream(
    userInput: string,
    onEvent: (ev: AgentStreamEvent) => void,
    history?: ChatMessage[],
    parentSignal?: AbortSignal,
  ): Promise<void> {
    // 全局超时包裹：整个 agent 调用超过 timeoutMs → 中断
    await withAgentTimeout(timeoutMs, onEvent, async (signal) => {
      await runStreamInner(userInput, onEvent, history, signal);
    }, parentSignal);
  }

  /** runStream 实际逻辑（被超时包裹） */
  async function runStreamInner(
    userInput: string,
    onEvent: (ev: AgentStreamEvent) => void,
    history?: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<void> {
    const messages: ChatMessage[] = [];
    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    // 历史消息（多轮记忆）：只保留 user/assistant 的对话（去掉旧的 tool 调用链，避免上下文膨胀）
    if (history?.length) {
      for (const h of history) {
        if (h.role === 'user' || h.role === 'assistant') {
          // 历史卫生：过滤空 content 的 assistant（含带 toolCalls 被剥掉的情况）→ 避免回传网关 400
          if (h.role === 'user' || (h.content !== null && h.content !== '')) {
            messages.push(h);
          }
        }
      }
    }
    messages.push({ role: 'user', content: userInput });

    const executions: ExecutedToolCall[] = [];
    const queryId = `q_${randomUUID().slice(0, 8)}`;
    let compressed = false;
    let finalAnswer = '';
    let citations: StructuredCitation[] | undefined;
    let modelRound = 0;
    // 失败止损：跨迭代计数连续失败
    const failureTracker = new FailureTracker(maxConsecutiveFails);
    // 重复调用检测：连续相同工具调用（成功也抓）→ 提醒模型停止空转
    const repeatDetector = new RepeatDetector();

    try {
      for (let iteration = 0; iteration < maxIterations; iteration++) {
        // 0. 压缩检查（pre-step）+ 窗口保护 + 用量上报
        if (compactionEngine) {
          const win = compactionEngine.checkWindow(messages);
          onEvent({ type: 'context_usage', usedTokens: win.usedTokens, contextWindow: compactionEngine.windowTokens, status: win.status });
          if (win.status === 'reject') {
            // 窗口超限：拒绝继续，提示用户新开会话
            onEvent({ type: 'text_delta', delta: '对话上下文已满（超过窗口上限）。请新开一个会话继续提问。' });
            onEvent({ type: 'complete', queryId });
            return;
          }
          if (win.status === 'compress' && !compressed) {
            const compResult = await compactionEngine.maybeCompress(messages, signal);
            if (compResult.compacted) {
              messages.length = 0;
              messages.push(...compResult.messages);
              compressed = true;
              // 压缩后用量上报
              onEvent({
                type: 'context_usage',
                usedTokens: compactionEngine.estimateUsage(messages),
                contextWindow: compactionEngine.windowTokens,
                status: 'ok',
                compacted: true,
                removedCount: compResult.removedCount,
              });
            }
          }
        }

        // 1. 调模型（流式）— 含不变式校验 + 可重试错误策略（对标 harness agent/request-error）
        let toolCalls: ToolCall[] = [];
        let contentParts: string[] = [];
        let truncated = false;
        let retryBudget = 1; // 每轮最多重试一次，避免无限重试
        // 不变式：开发态强校验，生产态 warn
        assertLoopRequest({ sessionId: queryId, model, messagesLength: messages.length, toolsLength: tools.toDefinitions().length });
        try {
          const modelResult = await consumeModelStream(provider, {
            model,
            messages,
            tools: tools.toDefinitions(),
            temperature,
            maxTokens,
            signal,
          }, ++modelRound, onEvent, (delta) => contentParts.push(delta));
          toolCalls = modelResult.toolCalls;
          truncated = modelResult.truncated;
        } catch (err) {
          if (signal?.aborted) return;
          // 溢出恢复（优先于重试）
          if (compactionEngine && (err as { code?: string }).code === 'CONTEXT_WINDOW_EXCEEDED' && !compressed) {
            const compResult = await compactionEngine.forceCompress(messages, signal);
            if (compResult.compacted) {
              messages.length = 0;
              messages.push(...compResult.messages);
              compressed = true;
              onEvent({
                type: 'context_usage',
                usedTokens: compactionEngine.estimateUsage(messages),
                contextWindow: compactionEngine.windowTokens,
                status: 'ok',
                compacted: true,
                removedCount: compResult.removedCount,
              });
              continue;
            }
          }
          // 可重试错误：429/5xx/NETWORK 等（通过 requestErrorPolicy waterfall 决策）
          const failureCode = (err as { code?: string }).code ?? 'UNKNOWN';
          const failureStatus = (err as { status?: number | null }).status ?? null;
          const retryAction = await requestErrorPolicy({
            turn: iteration + 1,
            step: modelRound,
            failure: { code: failureCode, message: err instanceof Error ? err.message : String(err), status: failureStatus },
            remainingRetries: retryBudget,
          });
          if (retryAction?.kind === 'retry' && retryBudget > 0) {
            retryBudget--;
            const delayMs = retryAction.delayMs ?? 500;
            await new Promise((r) => setTimeout(r, delayMs));
            // 重试本轮（不消耗 iteration）
            iteration--;
            continue;
          }
          // 流中断且已有部分输出 → 保留已输出 + 发 interrupted 错误（前端显示"回答被中断"）
          if (contentParts.length > 0) {
            onEvent({ type: 'error', message: '回答被中断（网络或服务异常），已输出部分保留。' });
            return;
          }
          throw err;
        }

        const assistantMsg: ChatMessage = {
          role: 'assistant',
          content: contentParts.join(''),
          ...(toolCalls.length ? { toolCalls } : {}),
        };
        messages.push(assistantMsg);

        // 2. 没有工具调用 → 结束
        if (!toolCalls.length) {
          finalAnswer = contentParts.join('');
          // finish_reason=length 且无内容 → 截断空回答，不当完成
          if (truncated && !finalAnswer) {
            onEvent({ type: 'error', message: '回答被截断（达到输出上限），请重试或简化问题。' });
            return;
          }
          break;
        }

        // 3. 执行工具调用（有界并发 + exclusive 屏障 + 有序提交，对标 harness tool-calls.ts）
        //    调度器保证：dispatch 可重叠，但结果回填严格按模型顺序
        const results = await scheduleToolCalls(tools, toolCalls, async (call) => {
          onEvent({ type: 'tool_start', name: call.name, arguments: call.arguments, callId: call.id });
          const started = Date.now();
          try {
            const tool = tools.get(call.name);
            const rawArgs = parseToolArguments(call.arguments);
            if (typeof rawArgs === 'string') {
              throw new Error(`工具参数不是合法 JSON: ${String(rawArgs).slice(0, 120)}`);
            }
            const args = rawArgs as Record<string, unknown>;
            const timed = await withToolTimeout(() => tool.execute(args, signal), toolTimeoutMs, signal);
            if (timed.timedOut) {
              const content = JSON.stringify({ error: `工具 ${call.name} 执行超时（${toolTimeoutMs}ms）`, code: 'TOOL_TIMEOUT' });
              onEvent({ type: 'tool_end', name: call.name, result: content.slice(0, 500), ok: false, callId: call.id, elapsedMs: Date.now() - started });
              return { call, content, ok: false, elapsedMs: Date.now() - started };
            }
            const content = JSON.stringify(timed.result);
            onEvent({ type: 'tool_end', name: call.name, result: content, ok: true, callId: call.id, elapsedMs: Date.now() - started });
            return { call, content, ok: true, elapsedMs: Date.now() - started };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            onEvent({ type: 'tool_end', name: call.name, result: message, ok: false, callId: call.id, elapsedMs: Date.now() - started });
            return { call, content: JSON.stringify({ error: message }), ok: false, elapsedMs: Date.now() - started };
          }
        }, { maxParallelToolCalls, toolExecutionMode });
        if (signal?.aborted) return;

        for (const r of results) {
          executions.push({
            call: r.call,
            result: r.content,
            ok: r.ok,
            elapsedMs: r.elapsedMs,
          });
          messages.push({
            role: 'tool',
            toolCallId: r.call.id,
            name: r.call.name,
            content: r.content,
          });
          // 失败止损：连续失败达到阈值 → 注入止损提示
          if (failureTracker.record(r.ok)) {
            messages.push({ role: 'user', content: failureTracker.stopPrompt() });
          }
          // 重复调用检测：连续相同调用（成功也抓）→ 提醒停止空转
          const reminder = repeatDetector.record(r.call);
          if (reminder) {
            messages.push({ role: 'user', content: reminder });
          }
        }

        // 停止条件提示：工具执行后，若已多轮（iteration>0），提示模型"够了就答"
        if (iteration > 0) {
          messages.push({
            role: 'user',
            content: '如果你已经获得了足够的信息，请直接给出最终回答；如果信息仍不足，请基于已有信息回答或明确说明"未能获取到准确信息"。避免不必要的额外工具调用。',
          });
        }
      }

      // 4b. 强制回答兜底：循环结束仍无回答（模型空转）→ 追加一轮"必须回答"
      if (!finalAnswer) {
        messages.push({
          role: 'user',
          content: '请立即给出最终回答。基于你已有的信息回答；如果没有信息，明确说"知识库中未找到相关信息"或"未能获取到准确信息"。不要调用任何工具。',
        });
        const forcedResult = await consumeModelStream(provider, {
          model,
          messages,
          tools: undefined, // 无工具 → 只能回答
          temperature,
          maxTokens,
          signal,
        }, ++modelRound, onEvent);
        finalAnswer = forcedResult.content;
      }

      // 4c. 兜底仍空 → 发 error 事件（不静默 complete）
      if (!finalAnswer) {
        onEvent({ type: 'error', message: '模型多次未能生成回答，请重试。' });
        return;
      }

      // 4. 引用验证 + 结构化 citations
      if (finalAnswer) {
        const allCitations = collectCitations(executions);
        if (allCitations.length) {
          citations = buildStructuredCitations(finalAnswer, allCitations);
          if (evidenceValidator) {
            const cited = allCitations.filter((c) => finalAnswer.includes(c.marker));
            if (cited.length) {
              const verdicts = await evidenceValidator.validate(finalAnswer, cited);
              const verdictByMarker = new Map(verdicts.map((v) => [v.marker, v]));
              citations = citations.map((c) => ({
                ...c,
                verdict: verdictByMarker.get(c.marker)?.verdict,
                score: verdictByMarker.get(c.marker)?.score,
              }));
            }
          }
          onEvent({ type: 'citations', citations });
        }
      }
      onEvent({ type: 'complete', queryId });
    } catch (err) {
      // 发完 error 事件后 rethrow：调用方的 try/catch 才能感知并记日志（前端仍只收 SSE error 事件）
      onEvent({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  /**
   * fastRag 混合模式：Router 判断 + 检索兜底。
   *   ① Router 判 need_kb=true → 检索 → 知识库回答
   *   ② Router 判 need_kb=false → 检索兜底（分数高仍走知识库，低才直接答）
   * @param history 会话历史（Router 判断时参考上文，避免"那怎么处理"被误判闲聊）
   */
  /**
   * fastRag 模型裁决版：规则短路 + 并行检索 + 带历史给模型裁决。
   *   ① 铁定常识（1+1/你好）→ 规则短路直接答
   *   ② 并行检索知识库（不阻塞）
   *   ③ 带历史 + 检索结果 + 工具 一起给模型 → 模型自己裁决：
   *        - 检索结果够 → 基于结果答（带引用）
   *        - 需要实时 → 调 fetch_url
   *        - 常识 → 直接答
   *        - 查不到 → 拒答
   * 模型裁决 = 有 deep 的理解力（济南→天气），并行+短路 = 快。
   */
  async function fastRag(userInput: string, opts: FastRagOptions, onEvent: (ev: AgentStreamEvent) => void, history?: ChatMessage[], parentSignal?: AbortSignal): Promise<void> {
    // 全局超时包裹
    await withAgentTimeout(timeoutMs, onEvent, async (signal) => {
      await fastRagInner(userInput, opts, onEvent, history, signal);
    }, parentSignal);
  }

  /** fastRag 实际逻辑（被超时包裹） */
  async function fastRagInner(userInput: string, opts: FastRagOptions, onEvent: (ev: AgentStreamEvent) => void, history?: ChatMessage[], signal?: AbortSignal): Promise<void> {
    const queryId = `q_${randomUUID().slice(0, 8)}`;
    const topK = opts.topK ?? 5;
    const threshold = opts.retrievalThreshold ?? 0.2;
    let answer = ''; // 提升到 try 外（catch 需访问）
    let modelRound = 0;

    // 0. 规则快速短路：铁定日常（1+1/你好）→ 直接答，零成本（不检索不裁决）
    if (!history?.length && isGeneralQuestion(userInput)) {
      // 短路路径也上报用量（估算直答 prompt），保证前端任何回答都能看到上下文指示
      const contextWindow = opts.contextWindow ?? Number(process.env.LLM_CONTEXT_WINDOW ?? 32_000);
      const used = estimateTokens(systemPrompt) + estimateTokens(userInput);
      onEvent({ type: 'context_usage', usedTokens: used, contextWindow, status: 'ok' });
      await generateDirectAnswer(userInput, provider, model, maxTokens, onEvent, history, signal, ++modelRound);
      if (signal?.aborted) return;
      onEvent({ type: 'complete', queryId });
      return;
    }

    try {
      // 1. Router 与低成本预热并行。Router 只负责优化路径，失败时保守查库。
      {
        const contextWindow = opts.contextWindow ?? Number(process.env.LLM_CONTEXT_WINDOW ?? 32_000);
        const used = estimateTokens(systemPrompt) + estimateTokens(userInput) + estimateMessagesTokens(history ?? []);
        onEvent({ type: 'context_usage', usedTokens: used, contextWindow, status: 'ok' });
      }
      const heuristicQuery = buildSearchQuery(userInput, history);
      const rawInput = userInput.trim();
      if (opts.router) {
        onEvent({
          type: 'tool_start',
          name: 'router',
          arguments: JSON.stringify({ query: rawInput, history: Boolean(history?.length) }),
          callId: 'router',
        });
      }
      const routerStartedAt = Date.now();
      let routerElapsedMs: number | undefined;
      const routerPromise = opts.router
        ? resolveRouterDecision(opts.router, userInput, history, opts.routerTimeoutMs, signal).then((decision) => {
            routerElapsedMs = Date.now() - routerStartedAt;
            return decision;
          })
        : Promise.resolve<RouterDecision | undefined>(undefined);
      const prefetchPromise = opts.router && opts.prefetch
        ? Promise.resolve().then(() => opts.prefetch!(heuristicQuery)).catch((err: unknown) => {
            console.warn(`[fastrag] BM25 预热失败: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          })
        : Promise.resolve<unknown>(undefined);
      const [decision, prefetched] = await Promise.all([routerPromise, prefetchPromise]);
      if (signal?.aborted) return;

      if (opts.router && decision) {
        onEvent({
          type: 'tool_end',
          name: 'router',
          result: JSON.stringify(decision),
          ok: !decision.fallback,
          callId: 'router',
          elapsedMs: routerElapsedMs ?? Date.now() - routerStartedAt,
        });
      }

      const routeQuery = decision?.query?.trim() || heuristicQuery;
      const generalThreshold = opts.generalRouteThreshold ?? 0.85;
      const canBypassKnowledge = Boolean(
        decision &&
        !decision.fallback &&
        (decision.intent === 'general' || decision.rawDecision?.intent === 'chat') &&
        (decision.confidence ?? 0) >= generalThreshold &&
        !decision.rawDecision?.requiresRetrieval &&
        !hasStrongKnowledgeSignal(userInput),
      );

      if (canBypassKnowledge) {
        await generateDirectAnswer(userInput, provider, model, maxTokens, onEvent, history, signal, ++modelRound);
        if (signal?.aborted) return;
        onEvent({ type: 'complete', queryId });
        return;
      }

      // 明确的实时问题不需要先查询企业知识库，交给裁决模型使用 fetch_url。
      const skipKnowledgeSearch = Boolean(
        decision &&
        !decision.fallback &&
        !decision.rawDecision?.requiresRetrieval &&
        (decision.intent === 'realtime' || decision.rawDecision?.intent === 'web' || isRealtimeFollowup(userInput, history, decision.intent)),
      );
      // 追问被拼接时双路检索：拼接 query 偏向上文主题，原始追问偏当前意图，
      // 单用任一路都可能漏召回（实测："迟到→那远程办公的呢"拼接路漏掉《远程办公制度》，原始追问恰好命中）
      const dual = routeQuery !== rawInput;
      let results: Awaited<ReturnType<FastRagOptions['retrieve']>>;
      let retrievalError: string | undefined;
      let retrievalStartedAt = Date.now();
      if (skipKnowledgeSearch) {
        results = [];
      } else {
        onEvent({
          type: 'tool_start',
          name: 'search_knowledge',
          arguments: JSON.stringify(dual ? { queries: [routeQuery, rawInput], top_k: topK } : { query: routeQuery, top_k: topK }),
          callId: 'fastrag',
        });
        const queries = dual ? [routeQuery, rawInput] : [routeQuery];
        retrievalStartedAt = Date.now();
        const settled = await Promise.allSettled(queries.map((query) => {
          const hint = query === heuristicQuery ? prefetched : undefined;
          return opts.retrieve(query, hint);
        }));
        const successful = settled
          .filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<FastRagOptions['retrieve']>>> => item.status === 'fulfilled')
          .map((item) => item.value);
        const errors = settled
          .filter((item): item is PromiseRejectedResult => item.status === 'rejected')
          .map((item) => item.reason instanceof Error ? item.reason.message : String(item.reason));
        if (successful.length) {
          results = dual ? mergeRetrievals(successful[0] ?? [], successful[1] ?? [], topK) : successful[0];
          if (errors.length) retrievalError = `部分检索失败：${errors.join('；')}`;
        } else {
          results = [];
          retrievalError = errors.join('；') || '知识库检索失败';
        }
      }
      const maxScore = results.length ? Math.max(...results.map((r) => r.score ?? 0)) : 0;
      const weakThreshold = opts.weakRetrievalThreshold ?? Math.min(0.1, threshold / 2);
      const hasKbResults = results.length > 0 && maxScore > threshold;
      const hasWeakKbResults = !hasKbResults && results.length > 0 && maxScore > weakThreshold;
      const retrievalStatus = retrievalError
        ? (results.length ? 'partial_error' : 'error')
        : hasKbResults ? 'hit' : hasWeakKbResults ? 'weak' : skipKnowledgeSearch ? 'skipped' : 'no_hit';
      if (!skipKnowledgeSearch) {
        onEvent({
          type: 'tool_end',
          name: 'search_knowledge',
          result: JSON.stringify({ total: results.length, maxScore, dual, status: retrievalStatus, error: retrievalError }),
          ok: !retrievalError,
          callId: 'fastrag',
          elapsedMs: Date.now() - retrievalStartedAt,
        });
      }

      // 检索服务不可用时不允许退化成通用模型回答。
      if (retrievalError && !results.length) {
        onEvent({ type: 'text_delta', delta: '知识库检索暂时不可用，请稍后重试。' });
        onEvent({ type: 'complete', queryId });
        return;
      }

      // 明确的企业问题没有证据时硬拒答，避免把“无命中”交给模型自由发挥。
      if (!retrievalError && !skipKnowledgeSearch && !hasKbResults && !hasWeakKbResults &&
        (decision?.intent === 'kb' || hasStrongKnowledgeSignal(userInput))) {
        onEvent({ type: 'text_delta', delta: '知识库中未找到相关信息。' });
        onEvent({ type: 'complete', queryId });
        return;
      }

      // 2. 组装 prompt：历史 + 检索结果（若有）+ 问题 → 模型裁决
      const historyText = history
        ?.filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content ?? '').slice(0, 200)}`)
        .join('\n') ?? '';

      const includeEvidenceContext = hasKbResults || hasWeakKbResults;
      const contextText = includeEvidenceContext
        ? results.map((r, i) => `[${i + 1}] ${r.content}`).join('\n\n')
        : '';
      const routeText = decision && !decision.fallback ? `【路由判断】${decision.intent}` : '【路由判断】不确定（按保守策略处理）';
      const statusText = retrievalError
        ? `【知识库状态】${retrievalStatus}。检索服务部分不可用，不要把未验证的企业事实当作答案。`
        : hasKbResults
          ? '【知识库状态】已找到达到门槛的候选内容。'
          : hasWeakKbResults
            ? '【知识库状态】只有弱相关候选内容。只能回答其中明确支持的事实；如果不足，请说明限制并请求澄清。'
            : skipKnowledgeSearch
              ? '【知识库状态】本轮未执行知识库检索，请按实时工具规则处理。'
              : '【知识库状态】没有找到达到相关度门槛的内容。';
      const routingPolicyText = !decision
        ? 'Router 未启用时，若问题明确属于常识或闲聊可以直接回答；涉及企业事实仍必须拒答或查库。'
        : decision.fallback
          ? 'Router 未能可靠判断；没有证据时必须拒答或请求澄清，不要自由补写企业事实。'
          : '只有路由明确且高置信为 general 时，才允许不查库直接回答；其他无证据情况必须拒答或请求澄清。';

      const judgePrompt = `${systemPrompt}

${historyText ? `【对话历史】\n${historyText}\n\n` : ''}${routeText}\n${statusText}\n\n${includeEvidenceContext ? `【检索到的知识库内容】\n${contextText}\n\n` : ''}【用户问题】\n${userInput}

请根据上述信息回答：
- 如果【检索到的知识库内容】能回答 → 基于它回答，并标注引用 [n]。
- 如果需要实时信息（如天气）→ 调用 fetch_url 工具抓取（如 https://wttr.in/城市?lang=zh&format=j1）。
- ${routingPolicyText}
- 如果知识库查不到且不需要实时 → 明确说"知识库中未找到相关信息"，不要编造。
- 如果知识库检索失败 → 明确说明暂时无法查询，不要用通用常识补写企业事实。`;

      // 3. 带工具循环的模型裁决（模型可调 fetch_url / 用检索结果）
      //    最多 maxToolRounds (默认 4) 轮工具；第最后一轮注入"最后机会"约束
      //    allowedTools 白名单过滤：fast 模式检索已预完成，search_knowledge 的结果不进 citations，默认不放行
      const maxToolRounds = opts.maxIterations ?? 4;
      const toolDefs = opts.allowedTools
        ? tools.toDefinitions().filter((d) => opts.allowedTools!.includes(d.name))
        : tools.toDefinitions();
      const contextWindow = opts.contextWindow ?? Number(process.env.LLM_CONTEXT_WINDOW ?? 32_000);
      const messages: ChatMessage[] = [{ role: 'user', content: judgePrompt }];
      const failureTracker = new FailureTracker(maxConsecutiveFails);
      const repeatDetector = new RepeatDetector();
      let lastHadToolCalls = false;

      for (let i = 0; i < maxToolRounds; i++) {
        // 用量上报（fast 路径不压缩，只展示；含 system prompt + 裁决 prompt + 已累积的工具消息）
        const usedTokens = estimateTokens(systemPrompt) + estimateMessagesTokens(messages);
        onEvent({ type: 'context_usage', usedTokens, contextWindow, status: usedTokens > contextWindow * 0.95 ? 'reject' : usedTokens > contextWindow * 0.8 ? 'compress' : 'ok' });
        let toolCalls: ToolCall[] = [];
        let contentParts: string[] = [];
        let truncated = false;
        // 最后一轮工具前注入"最后机会"约束
        if (i === maxToolRounds - 1) {
          messages.push({
            role: 'user',
            content: '这是你最后一次调用工具的机会。如果还需要信息，调用一次工具；然后必须基于所有已获得的信息给出最终回答。如果信息不足，明确说"未能获取到准确信息"。',
          });
        }
        assertLoopRequest({ model, messagesLength: messages.length, toolsLength: toolDefs.length });
        const modelResult = await consumeModelStream(provider, {
          model,
          messages,
          tools: toolDefs,
          temperature,
          maxTokens,
          signal,
        }, ++modelRound, onEvent, (delta) => {
          contentParts.push(delta);
          answer += delta;
        });
        toolCalls = modelResult.toolCalls;
        truncated = modelResult.truncated;
        messages.push({ role: 'assistant', content: modelResult.content, ...(toolCalls.length ? { toolCalls } : {}) });
        if (!toolCalls.length) {
          lastHadToolCalls = false;
          // 截断且无内容 → 不当完成（交给兜底/错误处理）
          if (truncated && !answer) {
            onEvent({ type: 'error', message: '回答被截断（达到输出上限），请重试或简化问题。' });
            return;
          }
          break; // 无工具调用 → 完成
        }

        lastHadToolCalls = true;

        // 执行工具（有界并发 + 有序提交，对齐 runStreamInner）
        const batchResults = await scheduleToolCalls(tools, toolCalls, async (call) => {
          onEvent({ type: 'tool_start', name: call.name, arguments: call.arguments, callId: call.id });
          const startedAt = Date.now();
          const reminder = repeatDetector.record(call);
          if (reminder) messages.push({ role: 'user', content: reminder });
          try {
            const tool = tools.get(call.name);
            const rawArgs = parseToolArguments(call.arguments);
            if (typeof rawArgs === 'string') throw new Error(`工具参数不是合法 JSON: ${String(rawArgs).slice(0, 120)}`);
            const args = rawArgs as Record<string, unknown>;
            const timed = await withToolTimeout(() => tool.execute(args, signal), toolTimeoutMs, signal);
            if (timed.timedOut) {
              const content = JSON.stringify({ error: `工具 ${call.name} 执行超时（${toolTimeoutMs}ms）`, code: 'TOOL_TIMEOUT' });
              onEvent({ type: 'tool_end', name: call.name, result: content.slice(0, 500), ok: false, callId: call.id, elapsedMs: Date.now() - startedAt });
              return { call, content, ok: false, elapsedMs: Date.now() - startedAt };
            }
            const content = JSON.stringify(timed.result);
            onEvent({ type: 'tool_end', name: call.name, result: content, ok: true, callId: call.id, elapsedMs: Date.now() - startedAt });
            return { call, content, ok: true, elapsedMs: Date.now() - startedAt };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            onEvent({ type: 'tool_end', name: call.name, result: message, ok: false, callId: call.id, elapsedMs: Date.now() - startedAt });
            return { call, content: JSON.stringify({ error: message }), ok: false, elapsedMs: Date.now() - startedAt };
          }
        }, { maxParallelToolCalls, toolExecutionMode });
        for (const r of batchResults) {
          messages.push({ role: 'tool', toolCallId: r.call.id, name: r.call.name, content: r.content });
          if (failureTracker.record(r.ok)) messages.push({ role: 'user', content: failureTracker.stopPrompt() });
          if (signal?.aborted) return;
        }
      }

      // 4. 强制回答：若循环结束时是以工具调用结束（未做总结）或完全没有回答，追加一轮"强制总结回答"
      if (lastHadToolCalls || !answer) {
        messages.push({
          role: 'user',
          content: '请立即给出最终回答。基于你前面已获取到的所有信息进行总结与解答；如果没有获取到需要的信息，明确说明原因与限制。不要调用任何工具。',
        });
        const forcedResult = await consumeModelStream(provider, {
          model,
          messages,
          tools: undefined, // 无工具 → 强制输出最终文本回答
          temperature,
          maxTokens,
          signal,
        }, ++modelRound, onEvent, (delta) => {
          answer += delta;
        });
        if (!answer && forcedResult.content) {
          answer += forcedResult.content;
        }
      }

      // 4b. 兜底仍空 → 发 error 事件（不静默 complete）
      if (!answer) {
        onEvent({ type: 'error', message: '模型多次未能生成回答，请重试。' });
        return;
      }

      // 4. 引用验证 + citations（仅当用了知识库结果）
      if (answer && hasKbResults) {
        const citations: StructuredCitation[] = results.slice(0, topK).map((r, i) => ({
          marker: `[${i + 1}]`,
          id: i + 1,
          title: r.title ?? '未知来源',
          sectionPath: r.sectionPath ?? null,
          page: null,
        }));
        if (evidenceValidator) {
          const cited = citations.filter((c) => answer.includes(c.marker));
          const verdicts = await evidenceValidator.validate(answer, cited.map((c) => ({
            marker: c.marker,
            evidenceText: results[Number(c.marker.replace(/[\[\]]/g, '')) - 1]?.content ?? '',
            title: c.title,
            sectionPath: c.sectionPath,
            page: c.page,
          })));
          const verdictByMarker = new Map(verdicts.map((v) => [v.marker, v]));
          citations.forEach((c) => {
            c.verdict = verdictByMarker.get(c.marker)?.verdict;
            c.score = verdictByMarker.get(c.marker)?.score;
          });
        }
        onEvent({ type: 'citations', citations });
      }
      onEvent({ type: 'complete', queryId });
    } catch (err) {
      if (signal?.aborted) return;
      // 流中断且已有部分输出 → 保留已输出 + 发 interrupted 错误（正常返回，回答已可用）
      if (answer) {
        onEvent({ type: 'error', message: '回答被中断（网络或服务异常），已输出部分保留。' });
        return;
      }
      // 无任何输出 → 发 error 事件后 rethrow，调用方可感知并记日志
      onEvent({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  return { run, runStream, fastRag, systemPrompt };
}

export type Agent = ReturnType<typeof createAgent>;

/**
 * 从事件流重建 AgentRunResult（run() 与 runWithLogStream 共用）。
 *
 * 事件流里没有"轮次边界"信息，这里按保守方式重建：
 *   - executions：按工具名 FIFO 配对 tool_start/tool_end（tool_end 事件不带 callId）
 *   - messages：user → 每个工具调用一组（assistant+toolCalls / tool 结果）→ 最终 assistant
 *     （每个调用单独成一条 assistant 消息，是审计视角的近似，非模型真实分轮）
 *   - iterations：有工具调用的 assistant 轮数 + 最终回答轮
 */
export function buildRunResultFromEvents(
  userInput: string,
  events: AgentStreamEvent[],
  queryId: string,
): AgentRunResult {
  // 按工具名 FIFO 配对 start/end（并行执行下 end 顺序可能与 start 不一致，但同名工具配对影响仅为耗时统计）
  const pendingByname = new Map<string, { call: ToolCall; startedAt: number }[]>();
  const executions: ExecutedToolCall[] = [];
  for (const ev of events) {
    if (ev.type === 'tool_start') {
      const q = pendingByname.get(ev.name) ?? [];
      q.push({ call: { id: ev.callId, name: ev.name, arguments: ev.arguments }, startedAt: Date.now() });
      pendingByname.set(ev.name, q);
    } else if (ev.type === 'tool_end') {
      const q = pendingByname.get(ev.name);
      const pending = q?.shift();
      if (!pending) continue; // 无对应 start（不应发生）
      executions.push({
        call: pending.call,
        result: ev.result,
        ok: ev.ok,
        elapsedMs: Date.now() - pending.startedAt,
      });
    }
  }

  const textParts: string[] = [];
  for (const ev of events) {
    if (ev.type === 'text_delta') textParts.push(ev.delta);
  }
  const finalContent = textParts.join('') || null;
  const messages: ChatMessage[] = [{ role: 'user', content: userInput }];
  for (const ex of executions) {
    messages.push({ role: 'assistant', content: '', toolCalls: [ex.call] });
    messages.push({ role: 'tool', toolCallId: ex.call.id, name: ex.call.name, content: ex.result });
  }
  messages.push({ role: 'assistant', content: finalContent });

  const citationsEvent = [...events].reverse().find((e) => e.type === 'citations');

  return {
    finalMessage: { role: 'assistant', content: finalContent },
    messages,
    executions,
    iterations: executions.length + 1,
    queryId,
    citations: citationsEvent?.type === 'citations' ? citationsEvent.citations : undefined,
  };
}

/**
 * fastRag 快速路径：先主动检索 → 结果拼 prompt → 单次 LLM 生成。
 * 省掉"模型决定检索"那次调用（约 6s），代价是牺牲多轮自主检索能力。
 * 适合大部分"直接问知识库"的问题。
 */
export interface FastRagOptions {
  /** 预检索函数：返回带编号的片段（调用方提供，如 HybridSearch） */
  retrieve: (query: string, prefetch?: unknown) => Promise<{ content: string; docId?: string; title?: string; sectionPath?: string[] | null; score?: number }[]>;
  /** 可选的低成本预热（例如 BM25）；必须在 Router 等待期间完成，失败不得阻断主检索 */
  prefetch?: (query: string) => Promise<unknown>;
  /** 检索片段数 */
  topK?: number;
  /** Router 分类器（可选）：判断是否需要查库 */
  router?: Router;
  /** Router 最长等待时间；超时保守进入知识库，默认 500ms */
  routerTimeoutMs?: number;
  /** 通用问题绕过知识库的最低置信度，默认 0.85 */
  generalRouteThreshold?: number;
  /** 检索兜底阈值：Router 判 false 后，检索最高分 > 阈值 → 仍走知识库 */
  retrievalThreshold?: number; // 默认 0.2
  /** 弱相关候选的最低分；低于该值视为无命中，默认 min(0.1, retrievalThreshold/2) */
  weakRetrievalThreshold?: number;
  /**
   * 裁决循环中允许模型调用的工具名白名单（可选）。
   * fast 模式的检索是预检索完成的，若再放行 search_knowledge，
   * 模型自检索的结果不会进 citations（引用无法对齐），默认建议只放行 fetch_url。
   */
  allowedTools?: string[];
  /** 裁决循环中最大工具调用轮数，默认 4 */
  maxIterations?: number;
  /** 上下文窗口（token），用于上报用量（fast 路径不压缩，仅展示），默认取 env LLM_CONTEXT_WINDOW 或 32000 */
  contextWindow?: number;
}

/**
 * 判断是否为"补充信息型追问"（历史存在 + 短补充）："我在天津"/"是的"/"对"等。
 * 这类问题不该检索，应该结合历史上下文回答。
 * 注：Router 带历史极慢（Qwen3-8B 8-27s），所以 followup 用轻量正则快速判断。
 */
function isFollowupInfo(q: string): boolean {
  const s = q.trim();
  if (s.length > 20) return false; // 太长的不是补充
  // "我在X" / "是的" / "对" / "好的" / "嗯" / 简短确认或位置
  return /^(我|我们)?在[^\s，。]{1,10}$/.test(s) ||
    /^(是的|对|对的|好的|嗯|嗯嗯|没错|对呀)$/.test(s) ||
    /^(我是|我住|我在|我家在)[^\s，。]{1,15}$/.test(s);
}

/**
 * 结合历史上下文的回答（带工具循环）：如"济南"接"天气"上文 → 模型理解指代 + 可调 fetch_url 查实时。
 * 带完整历史让模型理解指代，并提供工具（fetch_url）供实时数据查询。
 */
async function generateContextualAnswer(
  userInput: string,
  history: ChatMessage[],
  provider: ChatProvider,
  model: string,
  maxTokens: number | undefined,
  tools: ToolRegistry,
  onEvent: (ev: AgentStreamEvent) => void,
  signal?: AbortSignal,
  startingRound = 1,
): Promise<void> {
  const now = new Date();
  const dateStr = now.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const historyText = history
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content ?? '').slice(0, 200)}`)
    .join('\n');
  const prompt = `你是企业知识库助手。今天是 ${dateStr}。以下是对话历史，请结合历史理解用户当前的话并回答。

【对话历史】
${historyText}

【用户当前说】
${userInput}

请结合历史上下文回答。如果是补充信息（如城市名、位置、对前文的追问），就基于它继续之前的对话；
如果需要实时信息（如天气），请使用 fetch_url 工具抓取天气 API（如 https://wttr.in/城市?lang=zh&format=j1）查询。`;

  // 带工具循环：模型可调 fetch_url 等工具
  const messages: ChatMessage[] = [{ role: 'user', content: prompt }];
  for (let i = 0; i < 4; i++) {
    const modelResult = await consumeModelStream(provider, {
      model,
      messages,
      tools: tools.toDefinitions(),
      temperature: 0.7,
      maxTokens,
      signal,
    }, startingRound + i, onEvent);
    const toolCalls = modelResult.toolCalls;
    messages.push({ role: 'assistant', content: modelResult.content, ...(toolCalls.length ? { toolCalls } : {}) });
    if (!toolCalls.length) break; // 无工具调用 → 完成

    // 执行工具
    for (const call of toolCalls) {
      onEvent({ type: 'tool_start', name: call.name, arguments: call.arguments, callId: call.id });
      const startedAt = Date.now();
      try {
        const tool = tools.get(call.name);
        const args = JSON.parse(call.arguments || '{}');
        const output = await tool.execute(args, signal);
        const content = JSON.stringify(output);
        onEvent({ type: 'tool_end', name: call.name, result: content.slice(0, 500), ok: true, callId: call.id, elapsedMs: Date.now() - startedAt });
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
      } catch (err) {
        if (signal?.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        onEvent({ type: 'tool_end', name: call.name, result: message, ok: false, callId: call.id, elapsedMs: Date.now() - startedAt });
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: JSON.stringify({ error: message }) });
      }
    }
  }
}

async function resolveRouterDecision(
  router: Router,
  question: string,
  history: ChatMessage[] | undefined,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<RouterDecision> {
  try {
    const request = router.decide
      ? router.decide(question, history, signal)
      : router.classify(question, history, signal).then((intent) => ({
          intent,
          query: buildSearchQuery(question, history),
          // 旧 Router 没有校准置信度，不允许它绕过检索。
          confidence: 0,
        }));
    return await promiseWithTimeout(request, timeoutMs ?? 500);
  } catch (err) {
    console.warn(`[fastrag] Router 失败，保守查库: ${err instanceof Error ? err.message : String(err)}`);
    return {
      intent: 'unknown',
      query: buildSearchQuery(question, history),
      confidence: 0,
      fallback: true,
    };
  }
}

function isRealtimeFollowup(question: string, history: ChatMessage[] | undefined, intent: RouterDecision['intent']): boolean {
  if (intent !== 'followup' || !history?.length) return false;
  const historyText = history.map((m) => m.content ?? '').join('\n');
  // 仅将天气/新闻等明显实时会话的短补充（如“我在天津”）交给实时工具。
  return /天气|气温|新闻|股价|汇率|降雨|台风/.test(historyText) &&
    /^(我在|我住|我家在|我是)[^\s，。]{1,15}$/.test(question.trim());
}

async function promiseWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Router 超时（${timeoutMs}ms）`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 构建检索 query：轻量指代消解（启发式，不调 LLM 保延迟）。
 *
 * 只有当前问题"语义不完整"（含指代词/疑问省略，或过短）时才拼接上文主题，
 * 语义完整的问题直接用原文——避免"报销上限是多少 年假怎么申请"这类拼接噪声污染向量检索。
 * 生产可升级为 LLM 改写（延迟允许时），规则先顶住。
 */
export function buildSearchQuery(userInput: string, history?: ChatMessage[]): string {
  const q = userInput.trim();
  if (!history?.length) return q;
  // 找历史中最后一个 user 消息（上文主题）
  const lastUser = [...history].reverse().find((m) => m.role === 'user');
  if (!lastUser?.content) return q;

  // 指代/省略特征：代词、承接词，或"那…呢"式省略问句（"应该"里的"该"不算指代）
  const referential =
    /(它|他|她|他们|它们|这个|那个|(?<!应)该|上述|前面|刚才|上面|此)/.test(q) ||
    /^(那|那么|还有|另外|以及|然后|其次)/.test(q) ||
    /(呢|怎么办|如何处理|怎么处理|多少钱|多少天|多久|能不能|可以吗|行吗)[?？。!]?$/.test(q);
  // 短输入（<6 字，如"怎么办""出差的呢"）大概率是省略追问；≥6 字的完整短问不拼接
  const isElliptical = q.length < 6;
  if (!referential && !isElliptical) return q;
  // 拼接：上文主题 + 当前追问（检索时语义完整）
  return `${lastUser.content} ${q}`;
}

/**
 * 双路检索结果交错合并（去重）：两路各取第 i 名轮流入列，
 * 兼顾"上文主题"与"当前意图"，避免任一路独占 topK 把另一路的命中挤掉。
 */
function mergeRetrievals<T extends { docId?: string; title?: string; sectionPath?: string[] | null }>(
  primary: T[],
  secondary: T[],
  topK: number,
): T[] {
  const key = (r: T) => `${r.docId ?? r.title ?? ''}|${r.sectionPath?.join('/') ?? ''}`;
  const seen = new Set<string>();
  const merged: T[] = [];
  const n = Math.max(primary.length, secondary.length);
  for (let i = 0; i < n && merged.length < topK; i++) {
    for (const list of [primary, secondary]) {
      if (merged.length >= topK) break;
      const r = list[i];
      if (!r) continue;
      const k = key(r);
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(r);
    }
  }
  return merged;
}

/**
 * 判断是否为常识/闲聊问题（不需要检索，直接答）。
 * 规则启发式：命中常识关键词或明显闲聊 → true。
 * （生产可升级为 LLM 分类，规则先顶住，零延迟）
 */
function isGeneralQuestion(q: string): boolean {
  const s = q.trim();
  if (!s) return true;
  // 常识/计算/闲聊关键词
  const general = [
    /^1\+1/, /^\d+\s*[+\-*/]\s*\d+/, // 简单计算
    /^(你好|您好|hi|hello|嗨|在吗|你是谁|你叫什么|谢谢|再见|拜拜|早上好|晚上好|下午好)/i,
    /^(今天|现在|当前).*(几号|几点|日期|时间|星期)/,
    /^(什么是|介绍一下你自己|你能做什么|你会什么|帮我看看|谢谢|不客气)/,
    /^(你|请问你).*(多大了|是谁|叫什么)/,
  ];
  return general.some((re) => re.test(s));
}

/**
 * 常识/闲聊问题直接答（不检索，不引用）。
 */
async function generateDirectAnswer(
  userInput: string,
  provider: ChatProvider,
  model: string,
  maxTokens: number | undefined,
  onEvent: (ev: AgentStreamEvent) => void,
  history?: ChatMessage[],
  signal?: AbortSignal,
  round = 1,
): Promise<void> {
  // 无检索的轻量 prompt：正常对话（带当前日期时间，模型才能答"今天几号"）
  const now = new Date();
  const dateStr = now.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const timeStr = now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const historyText = history?.length
    ? history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content ?? '').slice(0, 200)}`)
      .join('\n')
    : '';
  const directPrompt = `你是一个友善的企业知识库助手。今天是 ${dateStr}，现在是 ${timeStr}。用户问了常识或闲聊问题，请正常回答（不需要检索知识库）。${historyText ? `\n【对话历史】\n${historyText}` : ''}\n用户：${userInput}`;
  try {
    await consumeModelStream(provider, {
      model,
      messages: [{ role: 'user', content: directPrompt }],
      temperature: 0.7,
      maxTokens,
      signal,
    }, round, onEvent);
  } catch (err) {
    if (signal?.aborted) return;
    onEvent({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * 从工具执行记录中收集所有检索片段（带编号）。
 * 检索工具（search_knowledge）的返回里带 results（含 content 等），
 * 全部收集（含编号 [n]），供结构化引用和验证使用。
 */
function collectCitations(executions: ExecutedToolCall[]) {
  const citations: import('../validation/evidence.js').Citation[] = [];
  let markerIndex = 1;
  for (const ex of executions) {
    // 只处理检索工具
    if (ex.call.name !== 'search_knowledge' || !ex.ok) continue;
    try {
      const data = JSON.parse(ex.result) as {
        results?: { content: string; title?: string; section?: string | null; section_path?: string[] | null; page?: number | null }[];
      };
      for (const r of data.results ?? []) {
        if (!r.content) continue;
        citations.push({
          marker: `[${markerIndex++}]`,
          evidenceText: r.content,
          title: r.title,
          section: r.section ?? null,
          sectionPath: r.section_path ?? null,
          page: r.page ?? null,
        });
      }
    } catch {
      /* 解析失败忽略 */
    }
  }
  return citations;
}

/**
 * 从正文提取实际用到的 [n] 标记 → 关联检索片段 → 生成结构化 citations。
 * 保证"答案必带 Citation"：正文里出现的每个 [n] 都有对应结构化引用。
 */
function buildStructuredCitations(
  answer: string,
  allCitations: import('../validation/evidence.js').Citation[],
): StructuredCitation[] {
  // 提取正文里所有 [n] 标记
  const used = new Set<number>();
  const re = /\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(answer))) {
    used.add(Number(m[1]));
  }

  const citations: StructuredCitation[] = [];
  for (const c of allCitations) {
    const id = Number(c.marker.replace(/[\[\]]/g, ''));
    if (!used.has(id)) continue; // 只保留实际引用的
    citations.push({
      marker: c.marker,
      id,
      title: c.title ?? '未知来源',
      sectionPath: c.sectionPath ?? null,
      page: c.page ?? null,
    });
  }
  // 按编号排序
  citations.sort((a, b) => a.id - b.id);
  return citations;
}
