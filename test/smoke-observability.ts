/**
 * 离线冒烟：SSE tool call 去重、取消信号贯通、分阶段耗时日志。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { createCompactionEngine } from '../src/llm/compaction';
import { createLoggingAgent } from '../src/llm/agent-logging';
import { ToolRegistry, type Tool } from '../src/tools/registry';
import { createFetchUrlTool } from '../src/tools/fetch-url';
import type { ChatOptions, ChatResult, StreamEvent } from '../src/llm/types';
import type { ChatProvider } from '../src/llm/provider';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function responseFromSse(chunks: unknown[]): Response {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function emptyChat(): Promise<ChatResult> {
  return Promise.resolve({ message: { role: 'assistant', content: 'ok' } });
}

function isAborted(signal: AbortSignal | null): boolean {
  return signal?.aborted === true;
}

async function testSseDedupAndProviderAbort(): Promise<void> {
  console.log('\n[用例1] SSE tool call 去重 + provider signal');
  let firstByteCount = 0;
  let capturedSignal: AbortSignal | null = null;
  const provider = createProvider({
    baseUrl: 'http://test.local/v1',
    apiKey: 'test',
    protocol: 'openai-chat',
    fetchImpl: (async (_input, init) => {
      capturedSignal = init?.signal ?? null;
      return responseFromSse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'fetch_url', arguments: '{"url":"https://example.com"}' } }] }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        // 兼容网关可能重复发送的终止 chunk
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    }) as typeof fetch,
  });
  const requestController = new AbortController();
  const events: StreamEvent[] = [];
  for await (const ev of provider.chatStream({
    model: 'test-model',
    messages: [{ role: 'user', content: '查天气' }],
    signal: requestController.signal,
    onFirstByte: () => { firstByteCount++; },
  })) {
    events.push(ev);
  }
  const calls = events.filter((ev): ev is Extract<StreamEvent, { type: 'tool_call_delta' }> => ev.type === 'tool_call_delta');
  check('重复 finish chunk 只产生一次 tool call', calls.length === 1, `n=${calls.length}`);
  check('tool call 参数保持完整', calls[0]?.argumentsDelta === '{"url":"https://example.com"}', `args=${calls[0]?.argumentsDelta}`);
  check('provider 收到调用方 AbortSignal', capturedSignal === requestController.signal);
  check('首字节回调只触发一次', firstByteCount === 1, `n=${firstByteCount}`);

  let pendingSignal: AbortSignal | null = null;
  const pendingProvider = createProvider({
    baseUrl: 'http://test.local/v1',
    apiKey: 'test',
    protocol: 'openai-chat',
    fetchImpl: (async (_input, init) => new Promise<Response>((_resolve, reject) => {
      pendingSignal = init?.signal ?? null;
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch,
  });
  const abortController = new AbortController();
  const pending = pendingProvider.chatStream({
    model: 'test-model',
    messages: [{ role: 'user', content: '慢请求' }],
    signal: abortController.signal,
  })[Symbol.asyncIterator]().next();
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  abortController.abort();
  try {
    await pending;
    check('provider 请求取消后结束', false, '未抛出取消错误');
  } catch {
    check('provider 请求取消后结束', true);
  }
  check('provider 底层 signal 被 abort', isAborted(pendingSignal));
}

async function testFetchUrlAbort(): Promise<void> {
  console.log('\n[用例2] fetch_url signal 贯通');
  let fetchSignal: AbortSignal | null = null;
  const tool = createFetchUrlTool({
    fetchImpl: (async (_input, init) => new Promise<Response>((_resolve, reject) => {
      fetchSignal = init?.signal ?? null;
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as typeof fetch,
  });
  const controller = new AbortController();
  const pending = tool.execute({ url: 'https://1.1.1.1/' }, controller.signal);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  controller.abort();
  try {
    await pending;
    check('fetch_url 取消后结束', false, '未抛出取消错误');
  } catch (err) {
    check('fetch_url 取消后结束', true, err instanceof Error ? err.message : String(err));
  }
  check('fetch_url 的实际 fetch signal 被 abort', isAborted(fetchSignal));
}

async function testAgentDeadlineSignal(): Promise<void> {
  console.log('\n[用例3] agent deadline signal 贯通');
  let modelSignal: AbortSignal | null = null;
  const provider: ChatProvider = {
    name: 'openai-chat',
    chat: emptyChat,
    async *chatStream(options: ChatOptions): AsyncIterable<StreamEvent> {
      modelSignal = options.signal ?? null;
      if (!options.signal) throw new Error('缺少模型 signal');
      await new Promise<void>((_resolve, reject) => {
        options.signal!.addEventListener('abort', () => reject(new Error('模型已取消')), { once: true });
      });
    },
  };
  const agent = createAgent({ provider, model: 'test-model', tools: new ToolRegistry(), timeoutMs: 20 });
  const events: string[] = [];
  await agent.runStream('超时问题', (ev) => {
    events.push(ev.type === 'error' ? ev.message : ev.type);
  });
  check('agent deadline abort 传到模型', isAborted(modelSignal));
  check('agent 发出超时事件', events.some((event) => event.startsWith('响应超时')));
}

async function testCompactionSignal(): Promise<void> {
  console.log('\n[用例4] 上下文压缩模型 signal');
  let capturedSignal: AbortSignal | null = null;
  const provider: ChatProvider = {
    name: 'openai-chat',
    chat: async (options: ChatOptions) => {
      capturedSignal = options.signal ?? null;
      return await new Promise<ChatResult>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('压缩已取消')), { once: true });
      });
    },
    async *chatStream(): AsyncIterable<StreamEvent> {
      yield { type: 'text_delta', delta: 'unused' };
    },
  };
  const engine = createCompactionEngine({ provider, contextWindow: 20, thresholdRatio: 0.1, retainTokens: 1 });
  const controller = new AbortController();
  const pending = engine.maybeCompress([
    { role: 'system', content: 'system' },
    { role: 'user', content: 'a'.repeat(100) },
    { role: 'assistant', content: 'b'.repeat(100) },
    { role: 'user', content: 'c'.repeat(100) },
  ], controller.signal);
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  controller.abort();
  try {
    await pending;
    check('压缩模型取消后结束', false, '未抛出取消错误');
  } catch {
    check('压缩模型取消后结束', true);
  }
  check('压缩模型收到 AbortSignal', isAborted(capturedSignal));
}

function createTimedProvider(): ChatProvider {
  let calls = 0;
  return {
    name: 'openai-chat',
    chat: emptyChat,
    async *chatStream(_options: ChatOptions): AsyncIterable<StreamEvent> {
      calls++;
      if (calls === 1) {
        yield { type: 'tool_call_delta', id: 'call_ping', name: 'ping', argumentsDelta: '{}' };
        yield { type: 'finish', finishReason: 'tool_calls' };
        return;
      }
      yield { type: 'text_delta', delta: '完成' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
}

async function testTimingLog(): Promise<void> {
  console.log('\n[用例5] 模型/工具分阶段耗时日志');
  const logPath = path.join(os.tmpdir(), `smoke-observability-${Date.now()}.ndjson`);
  const tools = new ToolRegistry();
  const ping: Tool = {
    definition: { type: 'function', name: 'ping', description: '测试工具', parameters: { type: 'object', properties: {} } },
    execute: async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return { pong: true };
    },
  };
  tools.register(ping);
  const logging = createLoggingAgent({
    provider: createTimedProvider(),
    model: 'test-model',
    tools,
    timeoutMs: 1000,
    logFilePath: logPath,
  });
  const events: string[] = [];
  await logging.runWithLogStream('测试耗时', (ev) => events.push(ev.type));
  const record = JSON.parse(fs.readFileSync(logPath, 'utf8').trim()) as {
    timing?: {
      model_first_byte_ms?: number;
      model_rounds: { round: number; elapsed_ms?: number; tool_call_count: number }[];
      tools: { name: string; started_ms: number; ended_ms?: number; elapsed_ms?: number; ok?: boolean }[];
    };
  };
  const timing = record.timing;
  check('日志含模型首字节', typeof timing?.model_first_byte_ms === 'number');
  check('日志含两轮模型耗时', timing?.model_rounds.length === 2, `rounds=${timing?.model_rounds.length}`);
  check('第一轮记录工具调用数', timing?.model_rounds[0]?.tool_call_count === 1);
  check('模型轮次含耗时', (timing?.model_rounds.every((round) => typeof round.elapsed_ms === 'number') ?? false));
  check('日志含工具开始/结束耗时', timing?.tools[0]?.name === 'ping' && typeof timing.tools[0].started_ms === 'number' && typeof timing.tools[0].ended_ms === 'number' && typeof timing.tools[0].elapsed_ms === 'number');
  check('观测事件不污染前端事件流', !events.some((type) => type.startsWith('model_')));
  fs.rmSync(logPath, { force: true });
}

async function main(): Promise<void> {
  await testSseDedupAndProviderAbort();
  await testFetchUrlAbort();
  await testAgentDeadlineSignal();
  await testCompactionSignal();
  await testTimingLog();
  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
