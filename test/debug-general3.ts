import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

async function main() {
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const provider = createProvider({ baseUrl: process.env.LLM_BASE_URL!, apiKey: process.env.LLM_API_KEY!, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: process.env.LLM_MODEL!, tools: registry });

  // 模拟 general 测试顺序：先 1+1（直接答），再 X200（检索）
  let answer = '';
  await agent.fastRag('1+1等于多少？', {
    retrieve: async (q) => (await search.search({ query: q, topK: 5 })).map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score })),
  }, (ev) => { if (ev.type === 'text_delta') answer += ev.delta; });
  console.log(`[1+1] ${answer.slice(0, 30)}`);

  answer = '';
  await agent.fastRag('X200 故障代码 E1 是什么问题？', {
    retrieve: async (q) => {
      const results = await search.search({ query: q, topK: 5 });
      console.log(`[debug] scores=${results.map(r => r.score.toFixed(3)).join(',')}`);
      return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
    },
  }, (ev) => {
    if (ev.type === 'text_delta') answer += ev.delta;
    if (ev.type === 'tool_end' && ev.name === 'search_knowledge') console.log(`[debug] tool_end=${ev.result}`);
  });
  console.log(`[X200] ${answer.slice(0, 80)}`);
  store.close();
}
main();
