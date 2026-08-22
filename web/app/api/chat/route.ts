/**
 * SSE 流式对话 API。
 *
 * 前端 POST /api/chat { question } → 后端跑 agent → SSE 流式返回：
 *   data: {"type":"text_delta","delta":"..."}     —— 回答逐字
 *   data: {"type":"citations","citations":[...]}  —— 结构化引用（含 verdict）
 *   data: {"type":"done","queryId":"..."}         —— 结束
 *
 * 复用后端 createLoggingAgent（回答 + 埋点日志一步）。
 */

import { NextRequest } from 'next/server';
import dotenv from 'dotenv';
import path from 'node:path';

// 加载上级目录的 .env（Next.js 只读 web/.env，我们的配置在 D:\agent\.env）
dotenv.config({ path: path.join(process.cwd(), '..', '.env') });

import { createLoggingAgent } from '@backend/llm/agent-logging';
import { createProvider } from '@backend/llm/provider';
import { createRouter } from '@backend/llm/router';
import { isRealtimeQuestion } from '@backend/llm/intent-signals';
import { createCompactionEngine } from '@backend/llm/compaction';
import { ToolRegistry } from '@backend/tools/registry';
import { createSearchKnowledgeTool } from '@backend/tools/search-knowledge';
import { createFetchUrlTool } from '@backend/tools/fetch-url';
import { SQLiteStore } from '@backend/search/sqlite-store';
import { createModelScopeEmbedder } from '@backend/search/embedder';
import { createSiliconFlowReranker } from '@backend/search/reranker';
import { HybridSearch, type HybridSearchPrefetch } from '@backend/search/search';
import { EvidenceValidator } from '@backend/validation/evidence';
import { SessionStore } from '@backend/session/session-store';
import { checkRateLimit, extractClientKey } from '@backend/guard/rate-limiter';
import { checkInputGuard, GUARD_BLOCK_MESSAGE } from '@backend/guard/input-guard';
import { redactForLog } from '@backend/guard/redactor';
import { QueryLogger } from '@backend/logging/query-log';
import type { ChatMessage } from '@backend/llm/types';

export const runtime = 'nodejs';

// 惰性单例：避免每次请求重建（embedding 缓存/连接复用）
let agent: ReturnType<typeof createLoggingAgent> | null = null;
let search: HybridSearch | null = null;
let intentRouter: ReturnType<typeof createRouter> | null = null;
let sessionStore: SessionStore | null = null;

function getSessionStore(): SessionStore {
  if (sessionStore) return sessionStore;
  sessionStore = new SessionStore(path.join(process.cwd(), '..', 'data', 'sessions.db'));
  return sessionStore;
}

/** 从会话历史（MessageRecord）组装 agent 的 ChatMessage[]（多轮记忆） */
function historyToMessages(records: { role: string; content: string | null; toolCalls?: unknown }[]): ChatMessage[] {
  return records
    .filter((r) => r.role === 'user' || r.role === 'assistant')
    // 历史卫生：过滤空 content 的 assistant（含带 toolCalls 被剥掉的情况）→ 避免回传网关 400
    .filter((r) => r.role === 'user' || (r.content !== null && r.content !== ''))
    // 带 toolCalls 的 assistant 轮次整轮丢弃（我们没存 tool 结果，回传残缺链无意义）
    .filter((r) => !r.toolCalls || (r.toolCalls as unknown[]).length === 0)
    .map((r) => ({ role: r.role as 'user' | 'assistant', content: r.content }));
}

function getSearch(): HybridSearch {
  if (search) return search;
  const dbPath = path.join(process.cwd(), '..', 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  return search;
}

function getIntentRouter(): ReturnType<typeof createRouter> | undefined {
  if (process.env.INTENT_ROUTER_ENABLED !== 'true') return undefined;
  if (intentRouter) return intentRouter;
  const baseUrl = process.env.INTENT_ROUTER_BASE_URL ?? process.env.LLM_BASE_URL ?? '';
  const apiKey = process.env.INTENT_ROUTER_API_KEY ?? process.env.LLM_API_KEY ?? '';
  const model = process.env.INTENT_ROUTER_MODEL ?? process.env.ROUTER_MODEL ?? '';
  if (!baseUrl || !model) return undefined;
  const routerProvider = createProvider({ baseUrl, apiKey, protocol: 'openai-chat' });
  intentRouter = createRouter({
    provider: routerProvider,
    model,
    timeoutMs: Number(process.env.INTENT_ROUTER_TIMEOUT_MS ?? 500),
  });
  return intentRouter;
}

function isHybridSearchPrefetch(value: unknown): value is HybridSearchPrefetch {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<HybridSearchPrefetch>;
  return typeof candidate.query === 'string' &&
    typeof candidate.ftsTopK === 'number' &&
    Array.isArray(candidate.results);
}

function getAgent() {
  if (agent) return agent;
  const s = getSearch();
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search: s }));
  registry.register(createFetchUrlTool()); // 实时信息（天气/新闻）用
  const provider = createProvider({
    baseUrl: process.env.LLM_BASE_URL ?? '',
    apiKey: process.env.LLM_API_KEY ?? '',
    protocol: 'openai-chat',
  });
  // 上下文压缩：窗口超 80% 摘要早期对话（溢出恢复也走这里）；窗口大小按模型实际配置
  const contextWindow = Number(process.env.LLM_CONTEXT_WINDOW ?? 32_000);
  const compactionEngine = createCompactionEngine({
    provider,
    summarizeModel: process.env.LLM_MODEL ?? '',
    contextWindow,
    retainTokens: Math.floor(contextWindow * 0.25),
  });
  agent = createLoggingAgent({
    provider,
    model: process.env.LLM_MODEL ?? '',
    tools: registry,
    compactionEngine,
    evidenceValidator: new EvidenceValidator(createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' })),
    logFilePath: path.join(process.cwd(), '..', 'rag_eval', 'logs', 'queries.ndjson'),
    // 一期 harness 对齐：有界并发 + exclusive 屏障（默认全 parallel，可通过 env 定制）
    maxParallelToolCalls: Number(process.env.AGENT_MAX_PARALLEL_TOOL_CALLS ?? 8),
    toolExecutionMode: process.env.AGENT_TOOL_MODES ? (() => { try { return JSON.parse(process.env.AGENT_TOOL_MODES); } catch { return undefined; } })() : undefined,
  } as any);
  return agent;
}

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: '请求体必须是合法的 JSON' }, { status: 400 });
  }
  const { question, mode, sessionId } = body as { question?: string; mode?: 'fast' | 'deep'; sessionId?: string };
  if (!question?.trim()) {
    return Response.json({ error: 'question 必填' }, { status: 400 });
  }

  // —— 企业一期：限流 + 输入风控（不消耗模型额度，命中直接 429/400 + 审计） ——
  const clientKey = extractClientKey(req as unknown as { headers: { get(name: string): string | null } }, sessionId);
  const rl = checkRateLimit(clientKey);
  if (!rl.allowed) {
    const retryAfterSec = Math.ceil((rl.retryAfterMs ?? 60_000) / 1000);
    // 审计：限流命中也落一条 ndjson（便于告警/看板），query 已脱敏
    try {
      const auditLogger = new QueryLogger({ filePath: require('node:path').join(process.cwd(), '..', 'rag_eval', 'logs', 'queries.ndjson') });
      await auditLogger.logQuery({
        query: redactForLog(question.trim().slice(0, 200)),
        retrieved: [],
        citations: [],
        verdicts: [],
        took_ms: 0,
        error: `RATE_LIMITED retryAfter=${retryAfterSec}s`,
        session_id: sessionId,
        client_ip: clientKey,
        guard: { verdict: 'block', reason: 'rate_limited' },
      } as any);
    } catch {}
    return new Response(JSON.stringify({ error: '请求过于频繁，请稍后再试', retryAfter: retryAfterSec }), {
      status: 429,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSec) },
    });
  }
  const guardRes = checkInputGuard(question);
  if (guardRes.verdict === 'block') {
    try {
      const auditLogger2 = new QueryLogger({ filePath: require('node:path').join(process.cwd(), '..', 'rag_eval', 'logs', 'queries.ndjson') });
      await auditLogger2.logQuery({
        query: redactForLog(question.trim().slice(0, 200)),
        retrieved: [],
        citations: [],
        verdicts: [],
        took_ms: 0,
        error: `GUARD_BLOCKED reason=${guardRes.reason} matched=${guardRes.matched}`,
        session_id: sessionId,
        client_ip: clientKey,
        guard: { verdict: 'block', reason: guardRes.reason, matched: guardRes.matched },
      } as any);
    } catch {}
    return Response.json({ error: GUARD_BLOCK_MESSAGE, reason: guardRes.reason }, { status: 400 });
  }
  const loggingAgent = getAgent();
  const { runWithLogStream, fastRagWithLog } = loggingAgent;
  const useFast = mode !== 'deep'; // 默认 fast（快）
  const sStore = getSessionStore();

  // 会话处理：新建 or 复用
  let sid = sessionId;
  const systemPrompt = loggingAgent.agentSystemPrompt ?? undefined; // agent 的 system prompt（含动态日期）
  if (!sid || !sStore.hasSession(sid)) {
    sid = sStore.createSession({ model: process.env.LLM_MODEL ?? '', systemPrompt });
  } else {
    // 恢复会话：检查是否存过 system_prompt（无则补存当前版）
    if (!sStore.getSystemPrompt(sid)) {
      sStore.setSystemPrompt(sid, systemPrompt ?? '');
    }
  }
  // 读历史（多轮记忆）
  const historyRecords = sStore.getMessages(sid, 50);
  const history = historyToMessages(historyRecords);
  // 本轮 turn = 已有消息轮数 + 1
  const turn = historyRecords.length ? Math.max(...historyRecords.map((m) => m.turn)) + 1 : 1;
  const isNewSession = historyRecords.length === 0;

  // 真流式 SSE：agent 事件实时转 SSE + 回答存回
  // 支持前端中断：req.signal abort → 停止 agent（跳过存回），关闭流
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let aborted = req.signal.aborted;
      const onAbort = () => {
        aborted = true;
        try { controller.close(); } catch { /* 已关闭 */ }
      };
      if (aborted) {
        try { controller.close(); } catch { /* 已关闭 */ }
        return;
      }
      // 前端取消 → 标记中断（agent 跑完但不再往下走）
      req.signal.addEventListener('abort', onAbort, { once: true });

      const send = (obj: unknown) => {
        if (aborted) return; // 中断后不再发送
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch { /* 流已关闭 */ }
      };
      let answer = '';
      let citations: unknown[] | null = null;
      const toolCalls: { id: string; name: string; arguments: string }[] = [];
      let errored = false; // agent 内部已发过 error 事件（SSE 已通知前端），catch 里不重复发
      // 从事件收集模型发起的工具调用（跳过 fastRag 预检索的合成事件 callId='fastrag'）
      const trackEvents = (ev: { type: string; name?: string; arguments?: string; callId?: string }) => {
        if (ev.type === 'tool_start' && ev.callId && ev.callId !== 'fastrag' && ev.callId !== 'router') {
          toolCalls.push({ id: ev.callId, name: ev.name ?? '', arguments: ev.arguments ?? '{}' });
        }
        if (ev.type === 'error') errored = true;
      };
      try {
        // 实时信息问题（天气/新闻/股价）→ 走 deep 模式（模型可调 fetch_url 抓数据）
        const needsRealtime = isRealtimeQuestion(question);
        if (useFast && !needsRealtime) {
          // 混合模式：预检索 + 模型裁决（快且不乱答），带历史上下文；fastRagWithLog 保证 fast 流量也落日志
          const search = getSearch();
          await fastRagWithLog(question.trim(), {
            router: getIntentRouter(),
            routerTimeoutMs: Number(process.env.INTENT_ROUTER_TIMEOUT_MS ?? 500),
            generalRouteThreshold: Number(process.env.INTENT_ROUTER_GENERAL_THRESHOLD ?? 0.85),
            prefetch: async (q) => search.prefetchBm25({ query: q, topK: 5 }),
            retrieve: async (q, prefetch) => {
              const results = await search.search({
                query: q,
                topK: 5,
                bm25Prefetch: isHybridSearchPrefetch(prefetch) ? prefetch : undefined,
              });
              return results.map((r) => ({ content: r.content, docId: r.docId, title: r.title, sectionPath: r.sectionPath, score: r.score }));
            },
            retrievalThreshold: 0.2, // rerank 分：间接相关的问题常见 0.2~0.3，0.3 太激进会误判"无知识库内容"而拒答
            // fast 路径不压缩，仅上报用量（与 deep 同一窗口口径）
            contextWindow: Number(process.env.LLM_CONTEXT_WINDOW ?? 32_000),
            // fast 模式检索已预完成：只放行 fetch_url（模型自调 search_knowledge 的结果不进 citations，引用对不齐）
            allowedTools: ['fetch_url'],
            maxIterations: Number(process.env.FAST_RAG_MAX_ITERATIONS ?? 4),
          }, (ev) => {
            trackEvents(ev);
            if (ev.type === 'text_delta') answer += ev.delta;
            if (ev.type === 'citations') citations = ev.citations;
            send(ev);
          }, history, req.signal); // 传历史给 Router（多轮记忆）并支持客户端取消
        } else {
          // 标准 agent（deep）：多轮检索 + 工具循环（含 fetch_url 抓实时数据）
          await runWithLogStream(question.trim(), (ev) => {
            trackEvents(ev);
            if (ev.type === 'text_delta') answer += ev.delta;
            if (ev.type === 'citations') citations = ev.citations;
            send(ev);
          }, history, req.signal);
        }

        // 前端中断 → 不存回（对话不完整，避免污染历史）
        if (aborted || req.signal.aborted) return;

        // 存回会话（一次事务写一轮）
        sStore.appendTurn(sid!, turn, [
          { role: 'user', content: question.trim() },
          ...(toolCalls.length ? [{ role: 'assistant' as const, content: null, toolCalls, toolCallId: null, citations: null }] : []),
          { role: 'assistant', content: answer || null, toolCalls: null, toolCallId: null, citations },
        ]);
        // 新会话 → 设标题（首条用户消息截断）
        if (isNewSession) {
          sStore.updateTitle(sid!, question.trim());
        }
        // 返回 sessionId 给前端
        send({ type: 'session', sessionId: sid });
      } catch (err) {
        // agent 内部已通过 SSE error 事件通知前端（errored=true）时，这里只记服务端日志不重复发送
        console.error(`[chat] query failed (session=${sid}):`, err);
        if (!aborted && !errored) {
          send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        req.signal.removeEventListener('abort', onAbort);
        try { controller.close(); } catch { /* 已关闭 */ }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
