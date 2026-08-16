/**
 * 耗时诊断：测量 agent 全链路各阶段耗时。
 *
 * 运行：tsx test/debug-latency.ts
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
import { EvidenceValidator } from '../src/validation/evidence';

async function time(label: string, fn: () => Promise<unknown>): Promise<number> {
  const t0 = Date.now();
  await fn();
  const ms = Date.now() - t0;
  console.log(`  ${label}: ${ms}ms`);
  return ms;
}

async function main() {
  const BASE = process.env.LLM_BASE_URL ?? '';
  const KEY = process.env.LLM_API_KEY ?? '';
  const MODEL = process.env.LLM_MODEL ?? '';
  const MS_KEY = process.env.MODELSCOPE_API_KEY ?? '';
  const SF_KEY = process.env.SILICONFLOW_API_KEY ?? '';

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: SF_KEY });

  console.log('=== 单次检索链路耗时 ===');
  const query = 'X200 故障代码 E1 怎么处理？';

  // 1. embedding（query 向量化）
  let qvec!: Float32Array;
  await time('embedding(query)', async () => {
    qvec = (await embedder.embed([query]))[0];
  });

  // 2. 混合检索（含向量计算 + BM25）
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  await time('混合检索(embedding+余弦+BM25+RRF)', async () => {
    await search.search({ query, topK: 5 });
  });

  // 3. Rerank
  await time('Rerank(硅基流动)', async () => {
    const all = store.getAllChunks();
    await reranker.rerank(query, all.slice(0, 10).map((c) => c.content), 5);
  });

  // 4. 引用验证（Rerank 又调一次）
  const validator = new EvidenceValidator(reranker);
  await time('引用验证(再次 Rerank)', async () => {
    await validator.validate('X200 故障代码 E1 表示温度传感器故障 [1]', [
      { marker: '[1]', evidenceText: '故障代码 E1：温度传感器故障。请断电重启。' },
    ]);
  });

  // 5. agent 完整（LLM 两次调用：工具轮 + 回答轮）
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry, evidenceValidator: validator });

  const t0 = Date.now();
  let llmFirstCall = 0; // 第一次 LLM 调用耗时（工具轮）
  let llmSecondCall = 0; // 第二次（回答轮）
  let inFirst = true;
  await agent.runStream(query, (ev: AgentStreamEvent) => {
    if (ev.type === 'tool_end') {
      llmFirstCall = Date.now() - t0 - llmSecondCall; // 简化：工具轮结束 ≈ 第一次 LLM + 工具
      inFirst = false;
    }
  });
  const total = Date.now() - t0;
  console.log(`  agent 全链路(LLM×2+检索×2+验证): ${total}ms`);

  console.log('\n=== 结论 ===');
  console.log('主要耗时在外部 API（embedding / LLM / rerank），每轮都是串行网络往返。');
  store.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
