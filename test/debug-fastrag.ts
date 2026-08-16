/**
 * fastRag vs 标准 agent 耗时对比。
 *
 * 运行：tsx test/debug-fastrag.ts
 */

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
  const BASE = process.env.LLM_BASE_URL ?? '';
  const KEY = process.env.LLM_API_KEY ?? '';
  const MODEL = process.env.LLM_MODEL ?? '';
  const MS_KEY = process.env.MODELSCOPE_API_KEY ?? '';

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  const query = 'X200 故障代码 E1 是什么问题？怎么处理？';

  // ---- 标准 agent（两次 LLM） ----
  let t0 = Date.now();
  let stdAnswer = '';
  await agent.runStream(query, (ev: AgentStreamEvent) => {
    if (ev.type === 'text_delta') stdAnswer += ev.delta;
  });
  const stdMs = Date.now() - t0;
  console.log(`[标准 agent] ${stdMs}ms（回答 ${stdAnswer.length} 字）`);

  // ---- fastRag（单次 LLM） ----
  t0 = Date.now();
  let fastAnswer = '';
  await agent.fastRag(query, {
    retrieve: async (q) => {
      const results = await search.search({ query: q, topK: 5 });
      return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath }));
    },
  }, (ev: AgentStreamEvent) => {
    if (ev.type === 'text_delta') fastAnswer += ev.delta;
  });
  const fastMs = Date.now() - t0;
  console.log(`[fastRag] ${fastMs}ms（回答 ${fastAnswer.length} 字）`);

  const saved = Math.round((1 - fastMs / stdMs) * 100);
  console.log(`\n=== 提速 ${saved}% ===`);
  console.log(`标准回答前 100 字: ${stdAnswer.slice(0, 100)}`);
  console.log(`fastRag 回答前 100 字: ${fastAnswer.slice(0, 100)}`);
  store.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
