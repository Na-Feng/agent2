/**
 * 离线冒烟：fastRag 的 allowedTools 白名单过滤 + fastRagWithLog 落日志。
 * 用假 provider（不发网络请求），运行：tsx test/smoke-fastrag-options.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { createLoggingAgent } from '../src/llm/agent-logging';
import type { ChatProvider, ProtocolName } from '../src/llm/provider';
import { ToolRegistry, type Tool } from '../src/tools/registry';
import type { StreamEvent, ChatOptions, ChatResult } from '../src/llm/types';

// 假 provider：记录收到的 tools，直接流式吐一段回答
function fakeProvider(seenTools: { name: string }[][]): ChatProvider {
  return {
    name: 'openai-chat' as ProtocolName,
    async chat(_o: ChatOptions): Promise<ChatResult> {
      return { message: { role: 'assistant', content: 'ok' } } as ChatResult;
    },
    async *chatStream(options: ChatOptions): AsyncIterable<StreamEvent> {
      seenTools.push((options.tools ?? []).map((d: { name: string }) => ({ name: d.name })));
      yield { type: 'text_delta', delta: '这是回答[1]' };
      yield { type: 'finish', finishReason: 'stop' } as StreamEvent;
    },
  };
}

const dummyTool = (name: string): Tool => ({
  definition: { type: 'function', name, description: '测试工具', parameters: { type: 'object', properties: {} } },
  execute: async () => ({}),
});

async function main() {
  const registry = new ToolRegistry();
  registry.register(dummyTool('fetch_url'));
  registry.register(dummyTool('search_knowledge'));
  const results = [
    { content: '片段内容A', docId: 'doc-1', title: '手册A', sectionPath: ['第一章'], score: 0.8 },
  ];

  // 1. allowedTools 过滤
  const seen: { name: string }[][] = [];
  const agent = createAgent({ provider: fakeProvider(seen), model: 'm', tools: registry });
  await agent.fastRag('测试问题', { retrieve: async () => results, allowedTools: ['fetch_url'] }, () => {});
  const toolNames = seen[0]?.map((t) => t.name) ?? [];
  console.log(`裁决循环可见工具: ${JSON.stringify(toolNames)}`);
  if (JSON.stringify(toolNames) !== JSON.stringify(['fetch_url'])) throw new Error('allowedTools 白名单未生效');

  // 2. 不传 allowedTools → 全部工具可见
  const seen2: { name: string }[][] = [];
  const agent2 = createAgent({ provider: fakeProvider(seen2), model: 'm', tools: registry });
  await agent2.fastRag('测试问题', { retrieve: async () => results }, () => {});
  const toolNames2 = (seen2[0]?.map((t) => t.name) ?? []).sort();
  if (JSON.stringify(toolNames2) !== JSON.stringify(['fetch_url', 'search_knowledge'])) throw new Error('默认应可见全部工具');
  console.log(`不传白名单时可见工具: ${JSON.stringify(toolNames2)}`);

  // 3. fastRagWithLog 落日志 + 事件透传
  const tmpLog = path.join(os.tmpdir(), `smoke-fastrag-log-${Date.now()}.ndjson`);
  const seen3: { name: string }[][] = [];
  const logging = createLoggingAgent({ provider: fakeProvider(seen3), model: 'm', tools: registry, logFilePath: tmpLog });
  const events: AgentStreamEvent[] = [];
  await logging.fastRagWithLog('测试问题', {
    retrieve: async () => results,
    allowedTools: ['fetch_url'],
  }, (ev) => events.push(ev));
  const lines = fs.readFileSync(tmpLog, 'utf-8').trim().split('\n');
  const rec = JSON.parse(lines[lines.length - 1]);
  console.log(`日志记录: query=${rec.query} retrieved=${JSON.stringify(rec.retrieved)} took_ms=${rec.took_ms}`);
  if (rec.query !== '测试问题' || rec.retrieved?.[0]?.docId !== 'doc-1') throw new Error('fastRagWithLog 未正确落日志');
  fs.rmSync(tmpLog, { force: true });
  if (!events.some((e) => e.type === 'text_delta')) throw new Error('事件未透传');

  console.log('全部通过');
}

main().catch((err) => { console.error(err); process.exit(1); });
