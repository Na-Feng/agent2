/**
 * 评估主脚本：跑对比表（Baseline vs +Rerank vs +后处理）。
 *
 * 前置：.env 配置 + data/kb.db 已索引
 * 运行：tsx rag_eval/run-eval.ts
 *
 * 输出：
 *   1. 对比表（Recall@10 / MRR / Accuracy）
 *   2. eval_history.json（历史留存）
 */

import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { createEvalRunner, printComparison, saveHistory, type EvalRunResult } from './runner';
import { manualEvalItems, generateEvalItemsFromDocs, type EvalItem } from './dataset';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { EvidenceValidator } from '../src/validation/evidence';
import { HybridSearch } from '../src/search/search';

async function main() {
  const MS_KEY = process.env.MODELSCOPE_API_KEY ?? '';
  const SF_KEY = process.env.SILICONFLOW_API_KEY ?? '';
  if (!MS_KEY || !SF_KEY) {
    console.error('缺少 MODELSCOPE_API_KEY / SILICONFLOW_API_KEY');
    process.exit(1);
  }

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: SF_KEY });

  // 用真实文档 ID 映射手工评估集的 relevant_doc_ids（标题关键词 → 真实 ID）
  const docs = store.listDocuments();
  const resolveDocId = (key: string): string => {
    // key 是标题关键词（如 "X200 智能温控器"），找包含它的文档
    const found = docs.find((d) => d.title.includes(key));
    return found?.id ?? '';
  };
  const manualRaw = manualEvalItems();
  const manual: EvalItem[] = manualRaw.map((item) => ({
    ...item,
    relevant_doc_ids: item.relevant_doc_ids
      .map((key) => resolveDocId(key))
      .filter(Boolean),
  }));

  // 评估集：手工 + LLM 生成
  console.log('[eval] 构建评估集...');
  let generated: typeof manual = [];
  const hasProvider = process.env.LLM_BASE_URL && process.env.LLM_API_KEY && process.env.LLM_MODEL;
  if (hasProvider) {
    const provider = createProvider({
      baseUrl: process.env.LLM_BASE_URL!,
      apiKey: process.env.LLM_API_KEY!,
      protocol: 'openai-chat',
    });
    generated = await generateEvalItemsFromDocs(store, {
      provider,
      model: process.env.LLM_MODEL!,
      perDoc: 3,
    });
  }
  const items = [...manual, ...generated];
  // 额度紧张时只跑手工核心场景（EVAL_SMALL=1）
  const finalItems = process.env.EVAL_SMALL === '1' ? manual : items;
  console.log(`[eval] 评估集 ${finalItems.length} 条（手工 ${manual.length} + 生成 ${generated.length}）`);

  // agent 回答函数（Accuracy 需要）
  let agentAnswer: ((q: string) => Promise<string>) | undefined;
  if (hasProvider) {
    const provider = createProvider({
      baseUrl: process.env.LLM_BASE_URL!,
      apiKey: process.env.LLM_API_KEY!,
      protocol: 'openai-chat',
    });
    const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
    const registry = new ToolRegistry();
    registry.register(createSearchKnowledgeTool({ search }));
    const agent = createAgent({
      provider,
      model: process.env.LLM_MODEL!,
      tools: registry,
      evidenceValidator: new EvidenceValidator(reranker),
    });
    agentAnswer = async (q) => (await agent.run(q)).finalMessage.content ?? '';
  }

  // 跑对比（withAgent 可选：网关可用时开 Accuracy）
  const withAgent = process.env.EVAL_AGENT === '1' && !!agentAnswer;
  const runner = createEvalRunner({ store, embedder, reranker, topK: 10 });
  const runs: EvalRunResult[] = [];

  console.log('\n[eval] Baseline（纯向量，无 rerank 无后处理）...');
  runs.push(await runner.run({ name: 'Baseline', useRerank: false, usePostProcess: false, withAgent, agentAnswer }, finalItems));

  console.log('[eval] + Rerank...');
  runs.push(await runner.run({ name: '+ Rerank', useRerank: true, usePostProcess: false, withAgent, agentAnswer }, finalItems));

  console.log('[eval] + 后处理...');
  runs.push(await runner.run({ name: '+ 后处理', useRerank: true, usePostProcess: true, withAgent, agentAnswer }, finalItems));

  // 输出对比表
  printComparison(runs);

  // 保存历史
  const historyPath = path.join(process.cwd(), 'rag_eval', 'eval_history.json');
  for (const run of runs) saveHistory(run, historyPath);

  // 失败案例诊断（Recall 为 false 的）
  console.log('\n[诊断] Recall 未命中的问题:');
  const failed = runs[runs.length - 1].metrics.details.filter((d) => !d.recall);
  if (failed.length) {
    failed.slice(0, 10).forEach((d) => console.log(`  ✗ ${d.question}`));
  } else {
    console.log('  （无，全部命中）');
  }

  store.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('[eval] 异常:', err);
  process.exit(1);
});
