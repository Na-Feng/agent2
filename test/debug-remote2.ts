import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { createRouter } from '../src/llm/router';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

async function main() {
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  const provider = createProvider({ baseUrl: process.env.LLM_BASE_URL!, apiKey: process.env.LLM_API_KEY!, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: process.env.LLM_MODEL!, tools: new (await import('../src/tools/registry')).ToolRegistry() });
  const routerProvider = createProvider({ baseUrl: 'https://api.siliconflow.cn/v1', apiKey: process.env.SILICONFLOW_API_KEY!, protocol: 'openai-chat' });
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3-8B' });

  const t0 = Date.now();
  let answer = '';
  let lastEvent = '';
  await agent.fastRag('公司的远程办公制度是什么？', {
    retrieve: async (q) => {
      const results = await search.search({ query: q, topK: 5 });
      console.log(`[debug] 检索 ${Date.now() - t0}ms, scores=${results.map(r => r.score.toFixed(3)).join(',')}`);
      return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
    },
    router,
  }, (ev: AgentStreamEvent) => {
    lastEvent = ev.type;
    if (ev.type === 'text_delta') answer += ev.delta;
    if (ev.type === 'tool_start') console.log(`[debug] ${Date.now() - t0}ms tool_start ${ev.name}`);
    if (ev.type === 'tool_end') console.log(`[debug] ${Date.now() - t0}ms tool_end ${ev.name}`);
    if (ev.type === 'complete') console.log(`[debug] ${Date.now() - t0}ms complete`);
    if (ev.type === 'error') console.log(`[debug] ${Date.now() - t0}ms ERROR ${ev.message}`);
  });
  console.log(`[debug] 总耗时 ${Date.now() - t0}ms, 最后事件 ${lastEvent}`);
  console.log(`[debug] 回答: ${answer.slice(0, 100)}`);
  store.close();
}
main();
