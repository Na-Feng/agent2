/**
 * 上下文用量上报冒烟（离线，假 provider / 假压缩引擎）。
 * 覆盖：deep 每轮上报、触发压缩后上报压缩后用量（compacted 标记）、fastRag 估算上报。
 * 运行：tsx test/smoke-context-usage.ts
 */
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import type { ChatProvider, ProtocolName } from '../src/llm/provider';
import type { ChatOptions, ChatResult, StreamEvent } from '../src/llm/types';
import type { CompactionEngine, CompactionResult } from '../src/llm/compaction';
import type { ChatMessage } from '../src/llm/types';
import { ToolRegistry } from '../src/tools/registry';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

const fakeProvider: ChatProvider = {
  name: 'openai-chat' as ProtocolName,
  async chat(): Promise<ChatResult> {
    return { message: { role: 'assistant', content: 'ok' } };
  },
  async *chatStream(_o: ChatOptions): AsyncIterable<StreamEvent> {
    yield { type: 'text_delta', delta: '回答' };
    yield { type: 'finish', finishReason: 'stop' } as StreamEvent;
  },
};

function makeEngine(windowTokens: number, alwaysCompact: boolean): CompactionEngine {
  const est = (msgs: ChatMessage[]) => Math.ceil(msgs.reduce((a, m) => a + (m.content?.length ?? 0) / 2, 0));
  return {
    windowTokens,
    estimateUsage: est,
    checkWindow: (msgs) => {
      const used = est(msgs);
      if (used > windowTokens * 0.95) return { status: 'reject', usedTokens: used };
      if (used > windowTokens * 0.8) return { status: 'compress', usedTokens: used };
      return { status: 'ok', usedTokens: used };
    },
    async maybeCompress(messages): Promise<CompactionResult> {
      if (!alwaysCompact) return { messages, compacted: false, removedCount: 0 };
      return {
        messages: [messages[0], { role: 'user', content: '[对话摘要] 早期对话已压缩' }, ...messages.slice(-2)],
        compacted: true,
        removedCount: messages.length - 3,
      };
    },
    async forceCompress(messages) {
      return { messages: [messages[0]], compacted: true, removedCount: messages.length - 1 };
    },
  };
}

const emptyRegistry = new ToolRegistry();

async function main() {
  // 1. deep：正常窗口 → 每轮上报 ok
  {
    const events: AgentStreamEvent[] = [];
    const agent = createAgent({
      provider: fakeProvider, model: 'm', tools: emptyRegistry,
      compactionEngine: makeEngine(10_000, false),
    });
    await agent.runStream('你好', (ev) => events.push(ev));
    const usages = events.filter((e): e is Extract<AgentStreamEvent, { type: 'context_usage' }> => e.type === 'context_usage');
    check('deep 上报 context_usage', usages.length >= 1, `${usages.length} 次`);
    check('窗口大小透传', usages[0]?.contextWindow === 10_000);
    check('状态 ok', usages.every((u) => u.status === 'ok' || u.status === 'compress'));
    check('无压缩标记', usages.every((u) => !u.compacted));
  }

  // 2. deep：窗口很小 → 触发压缩 → 上报压缩后用量（compacted: true）
  {
    const events: AgentStreamEvent[] = [];
    const agent = createAgent({
      provider: fakeProvider, model: 'm', tools: emptyRegistry,
      compactionEngine: makeEngine(450, true), // 窗口调到初始用量落在 compress 区间（>80% 且 <95%），避免直接 reject
    });
    await agent.runStream(
      '这是一段用来触发压缩逻辑的问题文本，长度适中即可。',
      (ev) => events.push(ev),
      [
        { role: 'user', content: '之前的问题一，关于考勤制度的迟到处理规定' },
        { role: 'assistant', content: '之前的问题一的回答，说明了迟到三十分钟以内的处理方式' },
        { role: 'user', content: '之前的问题二，关于加班调休的规则' },
        { role: 'assistant', content: '之前的问题二的回答，说明了加班时长的调休折算方式' },
      ],
    );
    const usages = events.filter((e): e is Extract<AgentStreamEvent, { type: 'context_usage' }> => e.type === 'context_usage');
    const compacted = usages.find((u) => u.compacted);
    check('触发压缩并上报', Boolean(compacted));
    check('压缩事件带 removedCount', (compacted?.removedCount ?? 0) > 0);
    check('压缩后状态回到 ok', compacted?.status === 'ok');
  }

  // 3. fastRag：估算上报（无引擎）
  {
    const events: AgentStreamEvent[] = [];
    const agent = createAgent({ provider: fakeProvider, model: 'm', tools: emptyRegistry as never });
    await agent.fastRag('X200 的保修政策是什么', {
      retrieve: async () => [{ content: '保修两年', docId: 'd1', title: '手册', score: 0.9 }],
      contextWindow: 8_000,
    }, (ev) => events.push(ev));
    const usages = events.filter((e): e is Extract<AgentStreamEvent, { type: 'context_usage' }> => e.type === 'context_usage');
    check('fastRag 上报 context_usage', usages.length >= 1, `${usages.length} 次`);
    check('fastRag 窗口透传', usages[0]?.contextWindow === 8_000);
    check('fastRag 用量非零', (usages[0]?.usedTokens ?? 0) > 0);
  }

  if (failed) {
    console.error(`\n${failed} 个用例失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
