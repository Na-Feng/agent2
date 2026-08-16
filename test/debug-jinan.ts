/**
 * Debug: 追问"济南"（上文天气）是否结合历史正确回答。
 */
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
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3.5-4B' });

  const history = [
    { role: 'user' as const, content: '今天天气怎么样' },
    { role: 'assistant' as const, content: '请问您想查询哪个城市的天气呢？' },
  ];
  let answer = '';
  await agent.fastRag('济南', {
    retrieve: async (q) => (await search.search({ query: q, topK: 5 })).map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score })),
    router,
  }, (ev: AgentStreamEvent) => {
    if (ev.type === 'text_delta') answer += ev.delta;
  }, history);
  console.log(`追问"济南"（上文天气）→ ${answer.slice(0, 150)}`);
  store.close();
}
main();
