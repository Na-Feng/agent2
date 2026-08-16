/**
 * Debug: 复现"查到没"空回答问题。
 */
import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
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

  const history = [
    { role: 'user' as const, content: '还有几天到七夕了' },
    { role: 'assistant' as const, content: '知识库中没有查到相关信息，我来通过公开数据确认 2026 年七夕对应的公历日期。' },
  ];

  const t0 = Date.now();
  let answer = '';
  const events: string[] = [];
  await agent.fastRag('查到没', {
    retrieve: async (q) => (await search.search({ query: q, topK: 5 })).map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score })),
  }, (ev: AgentStreamEvent) => {
    events.push(ev.type);
    if (ev.type === 'text_delta') answer += ev.delta;
    if (ev.type === 'tool_start') console.log(`[${Date.now() - t0}ms] tool_start ${ev.name} ${ev.arguments.slice(0, 80)}`);
    if (ev.type === 'tool_end') console.log(`[${Date.now() - t0}ms] tool_end ${ev.name} ok=${ev.ok} result=${ev.result.slice(0, 80)}`);
    if (ev.type === 'error') console.log(`[${Date.now() - t0}ms] ERROR ${ev.message}`);
    if (ev.type === 'complete') console.log(`[${Date.now() - t0}ms] complete`);
  }, history);
  console.log(`\n总耗时 ${Date.now() - t0}ms`);
  console.log(`事件: ${events.join(',')}`);
  console.log(`回答: "${answer.slice(0, 100)}" (${answer.length} 字)`);
  store.close();
}
main();
