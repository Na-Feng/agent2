/**
 * OpenAI chat 协议适配器（/v1/chat/completions）。
 *
 * 覆盖 DeepSeek / Qwen / GLM / Grok 等几乎所有第三方网关的兼容实现。
 * 负责：
 *   1. 统一消息 → OpenAI 请求体（含 tool 定义）
 *   2. OpenAI 响应 → 统一 ChatResult（解析 tool_calls）
 *   3. SSE 流式 → 统一 StreamEvent（增量拼接 tool_calls）
 *
 * 注：响应里的 reasoning_content / delta.reasoning_content 等非标准字段
 * 在部分网关（DeepSeek-R1 系）会出现在增量里，这里忽略不传，避免污染 content。
 */

import type {
  ChatMessage,
  ChatOptions,
  ChatResult,
  StreamEvent,
  ToolCall,
} from '../types';
import type { ChatProvider, ProviderConfig } from '../provider';
import { LlmError, httpStatusToCode, parseRetryAfter } from '../errors';

// ---------- OpenAI 协议线类型 ----------

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface OpenAIResponseMessage {
  content: string | null;
  tool_calls?: OpenAIToolCall[];
}

interface OpenAIErrorBody {
  error?: { message?: string; type?: string; code?: string };
  code?: string;
  message?: string;
}

// ---------- 消息转换 ----------

/** 统一消息 → OpenAI 消息 */
export function toOpenAIMessages(messages: ChatMessage[]): OpenAIMessage[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'system':
      case 'user':
        return { role: m.role, content: m.content };
      case 'assistant':
        return {
          role: 'assistant',
          content: m.content,
          tool_calls: m.toolCalls?.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        };
      case 'tool':
        // OpenAI 要求 tool 消息带 tool_call_id
        return {
          role: 'tool',
          content: m.content ?? '',
          tool_call_id: m.toolCallId ?? '',
        };
    }
  });
}

/** OpenAI assistant 消息 → 统一消息 */
export function fromOpenAIResponseMessage(msg: OpenAIResponseMessage): ChatMessage {
  const toolCalls: ToolCall[] | undefined = msg.tool_calls?.map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    arguments: tc.function.arguments,
  }));
  return {
    role: 'assistant',
    content: msg.content ?? null,
    ...(toolCalls?.length ? { toolCalls } : {}),
  };
}

// ---------- 请求 ----------

function buildBody(options: ChatOptions, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    messages: toOpenAIMessages(options.messages),
    stream,
  };
  if (options.tools?.length) {
    body.tools = options.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
  return body;
}

// ---------- 适配器实现 ----------

export function createOpenAIChatProvider(config: ProviderConfig): ChatProvider {
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? fetch;

  async function request(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const resp = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok) {
      // 尝试解析网关错误体（不同网关结构差异大，尽量兜底）
      let detail = `HTTP ${resp.status}`;
      try {
        const raw = (await resp.json()) as OpenAIErrorBody;
        detail = raw.error?.message || raw.message || detail;
        // 兼容 {"code": "...", "error": "..."} 与 {"error": {"message": "..."}} 两种
        if (raw.code && !raw.error?.code) detail = `${raw.code}: ${detail}`;
      } catch {
        /* 非 JSON 错误体，忽略 */
      }
      // 稳定错误码：上层（重试/压缩）按 code 白名单决策
      const code = httpStatusToCode(resp.status, detail);
      throw new LlmError(code, `[openai-chat] ${detail}`, {
        status: resp.status,
        retryAfterMs: parseRetryAfter(resp.headers.get('retry-after')),
      });
    }
    return resp;
  }

  /** 非流式 */
  async function chat(options: ChatOptions): Promise<ChatResult> {
    const resp = await request(buildBody(options, false), options.signal);
    const data = (await resp.json()) as {
      choices?: { message?: OpenAIResponseMessage; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = data.choices?.[0];
    if (!choice?.message) {
      throw new Error('[openai-chat] 响应缺少 choices[0].message');
    }
    // EMPTY_RESPONSE：stop 且零内容零工具调用 → 空回答错误（可重试）
    const msg = fromOpenAIResponseMessage(choice.message);
    const isEmpty = !msg.content && !msg.toolCalls?.length;
    if (isEmpty && choice.finish_reason === 'stop') {
      throw new LlmError('EMPTY_RESPONSE', '[openai-chat] 模型返回空回答（stop 且无内容）');
    }
    return {
      message: msg,
      usage: data.usage
        ? {
            inputTokens: data.usage.prompt_tokens ?? 0,
            outputTokens: data.usage.completion_tokens ?? 0,
          }
        : undefined,
      finishReason: choice.finish_reason,
    };
  }

  /** 流式：SSE 解析，归一化为统一事件流 */
  async function* chatStream(options: ChatOptions): AsyncIterable<StreamEvent> {
    const controller = new AbortController();
    const resp = await request(buildBody(options, true), options.signal ?? controller.signal);

    if (!resp.body) throw new Error('[openai-chat] 流式响应缺少 body');

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let firstByteNotified = false;

    // tool_calls 增量按 index 累积
    const toolAccum: Map<number, { id: string; name: string; arguments: string }> =
      new Map();
    // 一些兼容网关会发送多个带 finish_reason 的收尾 chunk。
    // 累积的 tool call 只能在整个响应中发出一次，否则同一个工具会被执行多次。
    let toolCallsEmitted = false;
    let hasAnyContent = false; // 是否有文本输出（EMPTY_RESPONSE 检测）

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          if (!firstByteNotified) {
            firstByteNotified = true;
            options.onFirstByte?.();
          }

          let json: unknown;
          try {
            json = JSON.parse(payload);
          } catch {
            continue; // 半行数据，等待下一帧
          }

          const chunk = json as {
            choices?: {
              delta?: {
                content?: string | null;
                tool_calls?: {
                  index: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }[];
              };
              finish_reason?: string | null;
            }[];
          };

          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content) {
            hasAnyContent = true;
            yield { type: 'text_delta', delta: delta.content };
          }

          // tool_calls 增量：OpenAI 流式会把 id/name/arguments 分片下发
          // 防护：闭合后的迟到 delta 忽略（防拼接错乱）；finish 时丢弃未闭合（arguments 不完整）
          if (!toolCallsEmitted) {
            for (const tc of delta?.tool_calls ?? []) {
              const acc = toolAccum.get(tc.index) ?? { id: '', name: '', arguments: '' };
              if (tc.id) acc.id = tc.id;
              if (tc.function?.name) acc.name += tc.function.name;
              if (tc.function?.arguments) acc.arguments += tc.function.arguments;
              toolAccum.set(tc.index, acc);
            }
          }

          const finish = chunk.choices?.[0]?.finish_reason;
          if (finish) {
            // 未知 finish_reason（content_filter 等）→ 可路由错误（不能静默当 stop）
            const knownReasons = ['stop', 'length', 'tool_calls', 'function_call'];
            if (!knownReasons.includes(finish)) {
              yield { type: 'error', message: `UNKNOWN_FINISH: 模型返回未知结束原因 ${finish}` };
            } else {
              // EMPTY_RESPONSE：stop 且零文本零工具调用 → 空回答错误
              if (finish === 'stop' && !hasAnyContent && toolAccum.size === 0) {
                yield { type: 'error', message: 'EMPTY_RESPONSE: 模型返回空回答（stop 且无内容）' };
              } else if (finish === 'length' && hasAnyContent) {
                // 截断且有部分输出 → truncated 事件（前端提示"发送'继续'续写"）
                yield { type: 'truncated', message: '回答被截断（达到输出上限），已有输出保留。可发送"继续"让模型接着输出。' };
              } else {
                // 收尾：把累积的 tool_calls 全部发出去（仅发 id/name 完整的；max-tokens 截断时丢弃未闭合）。
                // 只允许第一次终止 chunk 发出，兼容网关重复发送 finish chunk 的行为。
                if (!toolCallsEmitted) {
                  for (const acc of toolAccum.values()) {
                    // 未闭合（缺 id 或 name）且是截断 → 丢弃（参数不完整不能安全执行）
                    if (finish === 'length' && (!acc.id || !acc.name)) continue;
                    yield {
                      type: 'tool_call_delta',
                      id: acc.id,
                      name: acc.name,
                      argumentsDelta: acc.arguments,
                    };
                  }
                  toolCallsEmitted = true;
                }
                yield { type: 'finish', finishReason: finish };
              }
            }
          }
        }
      }
    } catch (err) {
      yield { type: 'error', message: err instanceof Error ? err.message : String(err) };
    } finally {
      controller.abort();
    }
  }

  return { name: 'openai-chat', chat, chatStream };
}
