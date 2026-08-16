import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { createRouter } from '../src/llm/router';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { createFetchUrlTool } from '../src/tools/fetch-url';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import { SessionStore } from '../src/session/session-store';

async function main() {
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  registry.register(createFetchUrlTool());
  const provider = createProvider({ baseUrl: process.env.LLM_BASE_URL!, apiKey: process.env.LLM_API_KEY!, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: process.env.LLM_MODEL!, tools: registry });
  const routerProvider = createProvider({ baseUrl: 'https://api.siliconflow.cn/v1', apiKey: process.env.SILICONFLOW_API_KEY!, protocol: 'openai-chat' });
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3-8B' });

  const sStore = new SessionStore(path.join(process.cwd(), 'data', 'sessions.db'));

  // 模拟完整会话
  const sid = sStore.createSession({ model: process.env.LLM_MODEL! });

  // 第一轮：天气（deep 模式，无历史）
  console.log('=== 第一轮：天气怎么样？ ===');
  let answer1 = '';
  const events1: string[] = [];
  await agent.runStream('今天天气怎么样？', (ev: AgentStreamEvent) => {
    events1.push(ev.type);
    if (ev.type === 'text_delta') answer1 += ev.delta;
  });
  console.log(`事件: ${events1.join(',')}`);
  console.log(`答1: ${answer1.slice(0, 80)}`);
  sStore.appendTurn(sid, 1, [
    { role: 'user', content: '今天天气怎么样？' },
    { role: 'assistant', content: answer1, toolCalls: null, toolCallId: null, citations: null },
  ]);

  // 第二轮：我在天津（fast 模式，带历史）
  console.log('\n=== 第二轮：我在天津 ===');
  const history = sStore.getMessages(sid).map((m) => ({ role: m.role, content: m.content })).filter((m) => m.role === 'user' || m.role === 'assistant');
  console.log(`历史: ${JSON.stringify(history.map(h => `${h.role}:${(h.content||'').slice(0,20)}`))}`);
  let answer2 = '';
  const events2: string[] = [];
  await agent.fastRag('我在天津', {
    retrieve: async (q) => {
      const results = await search.search({ query: q, topK: 5 });
      console.log(`[debug] 检索 "${q}" scores=${results.map(r => r.score.toFixed(3)).join(',')}`);
      return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
    },
    router,
  }, (ev: AgentStreamEvent) => {
    events2.push(ev.type);
    if (ev.type === 'text_delta') answer2 += ev.delta;
    if (ev.type === 'tool_start') console.log(`[debug] tool_start ${ev.name}`);
    if (ev.type === 'tool_end') console.log(`[debug] tool_end ${ev.name} result=${ev.result.slice(0, 80)}`);
  }, history);
  console.log(`事件: ${events2.join(',')}`);
  console.log(`答2: ${answer2.slice(0, 120)}`);
  store.close();
  sStore.close();
}
main();
