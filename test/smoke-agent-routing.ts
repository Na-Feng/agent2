import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import type { ChatProvider } from '../src/llm/provider';
import type { ChatMessage, ChatResult, StreamEvent } from '../src/llm/types';
import { ToolRegistry } from '../src/tools/registry';
import { createRouter, type Router, type RouterDecision } from '../src/llm/router';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function createAnswerProvider(): ChatProvider {
  async function* chatStream(): AsyncIterable<StreamEvent> {
    yield { type: 'text_delta', delta: '回答内容 [1]' };
    yield { type: 'finish', finishReason: 'stop' };
  }

  const chat = async (): Promise<ChatResult> => ({
    message: { role: 'assistant', content: '回答内容 [1]' },
  });

  return { name: 'openai-chat', chat, chatStream };
}

function createTestRouter(decision: RouterDecision | Error): Router {
  return {
    async classify() {
      if (decision instanceof Error) throw decision;
      return decision.intent;
    },
    async decide() {
      if (decision instanceof Error) throw decision;
      return decision;
    },
  };
}

async function runFast(
  question: string,
  router: Router,
  retrieve: (query: string) => Promise<{ content: string; title?: string; score?: number }[]>,
  history?: ChatMessage[],
): Promise<{ answer: string; queries: string[]; events: AgentStreamEvent[] }> {
  const queries: string[] = [];
  const events: AgentStreamEvent[] = [];
  let answer = '';
  const agent = createAgent({
    provider: createAnswerProvider(),
    model: 'test-model',
    tools: new ToolRegistry(),
    timeoutMs: 2_000,
  });

  await agent.fastRag(
    question,
    {
      router,
      retrieve: async (query) => {
        queries.push(query);
        return retrieve(query);
      },
    },
    (event) => {
      events.push(event);
      if (event.type === 'text_delta') answer += event.delta;
    },
    history,
  );

  return { answer, queries, events };
}

async function main() {
  console.log('\n[Router] 结构化意图与 Query 改写');
  {
    const provider: ChatProvider = {
      name: 'openai-chat',
      chat: async () => ({
        message: {
          role: 'assistant',
          content: '前缀 {"intent":"kb","query":"差旅报销审批流程","confidence":0.93} 后缀',
        },
      }),
      async *chatStream() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const router = createRouter({ provider, model: 'router-test', timeoutMs: 100 });
    const decision = await router.decide!('那怎么报销？');
    check('Router 能解析结构化意图', decision.intent === 'kb');
    check('Router 返回改写 Query', decision.query === '差旅报销审批流程');
    check('Router 保留置信度', decision.confidence === 0.93);
  }

  console.log('\n[Router] 超时保守降级');
  {
    const provider: ChatProvider = {
      name: 'openai-chat',
      chat: () => new Promise(() => undefined),
      async *chatStream() {
        yield { type: 'finish', finishReason: 'stop' };
      },
    };
    const router = createRouter({ provider, model: 'router-test', timeoutMs: 5 });
    const decision = await router.decide!('公司的年假制度是什么？');
    check('超时标记 fallback', decision.fallback === true);
    check('超时不放行到 general', decision.intent === 'unknown');
  }

  console.log('\n[路由] 高置信通用问题跳过知识库');
  {
    const result = await runFast(
      '地球到月球有多远？',
      createTestRouter({ intent: 'general', query: '', confidence: 0.96 }),
      async () => [{ content: '不应该被读取', score: 0.9 }],
    );
    check('通用问题不触发检索', result.queries.length === 0);
    check('通用问题仍然回答', result.answer.length > 0);
  }

  console.log('\n[路由] 知识库问题使用改写 Query');
  {
    const result = await runFast(
      '那这个怎么报销？',
      createTestRouter({ intent: 'kb', query: '差旅报销额度与审批流程', confidence: 0.98 }),
      async () => [{ content: '差旅报销需要主管审批。', title: '制度', score: 0.9 }],
    );
    check('知识库问题触发检索', result.queries.length >= 1);
    check('检索使用改写 Query', result.queries.includes('差旅报销额度与审批流程'), result.queries.join(' | '));
  }

  console.log('\n[路由] Router 失败时保守查库');
  {
    const result = await runFast(
      '公司的年假制度是什么？',
      createTestRouter(new Error('router timeout')),
      async () => [],
    );
    check('Router 失败仍触发检索', result.queries.length === 1);
    check('Router 失败不是静默成功', result.events.some((event) => event.type === 'tool_end' && event.name === 'router' && !event.ok));
  }

  console.log('\n[检索] 企业问题的检索异常不退化成闲聊');
  {
    const result = await runFast(
      '公司的年假制度是什么？',
      createTestRouter({ intent: 'kb', query: '公司年假制度', confidence: 0.99 }),
      async () => { throw new Error('embedding service unavailable'); },
    );
    check('检索异常给出明确降级提示', result.answer.includes('知识库检索暂时不可用'));
    check('检索异常事件标记失败', result.events.some((event) => event.type === 'tool_end' && event.name === 'search_knowledge' && !event.ok));
  }

  console.log('\n[检索] 企业问题无命中时硬拒答');
  {
    const result = await runFast(
      '公司的食堂菜谱是什么？',
      createTestRouter({ intent: 'kb', query: '公司食堂菜谱', confidence: 0.99 }),
      async () => [],
    );
    check('无命中返回拒答', result.answer.includes('知识库中未找到'));
  }

  console.log('\n[追问] 实时会话的位置补充不查知识库');
  {
    const result = await runFast(
      '我在天津',
      createTestRouter({ intent: 'followup', query: '天津天气', confidence: 0.95 }),
      async () => [{ content: '不应该被读取', score: 0.9 }],
      [
        { role: 'user', content: '今天天气怎么样？' },
        { role: 'assistant', content: '请问您在哪个城市？' },
      ],
    );
    check('实时位置补充不触发知识库', result.queries.length === 0);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
