/**
 * RAG 评估运行器：跑全链路，输出指标。
 *
 * 用法（评估脚本）：
 *   const runner = createEvalRunner({ store, embedder, reranker });
 *   const baseline = await runner.run({ name: 'Baseline', useRerank: false, usePostProcess: false });
 *   const reranked = await runner.run({ name: '+ Rerank', useRerank: true, usePostProcess: false });
 *   const full = await runner.run({ name: '+ 后处理', useRerank: true, usePostProcess: true });
 *   printComparison([baseline, reranked, full]);
 */

import type { SQLiteStore } from '../src/search/sqlite-store';
import type { Embedder } from '../src/search/embedder';
import type { Reranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import { postProcess } from '../src/search/postprocess';
import fs from 'node:fs';
import type { EvalItem } from './dataset';
import { aggregateMetrics, fmtPct, fmtFloat, type EvalMetrics } from './metrics';
import { computeRetrievalMetrics, computeAnswerAccuracy } from './metrics';

export interface EvalRunConfig {
  /** 跑的名称，如 "Baseline" / "+ Rerank" */
  name: string;
  /** 是否启用 Rerank */
  useRerank?: boolean;
  /** 是否启用后处理 */
  usePostProcess?: boolean;
  /** 是否跑 agent 回答（Accuracy 需要，慢；检索指标不需要） */
  withAgent?: boolean;
  /** agent 回答函数（withAgent=true 时需要） */
  agentAnswer?: (question: string) => Promise<string>;
}

export interface EvalRunnerOptions {
  store: SQLiteStore;
  embedder: Embedder;
  reranker?: Reranker;
  topK?: number; // 默认 10
}

export interface EvalRunResult {
  name: string;
  metrics: EvalMetrics;
  /** 该配置的快照（复现用） */
  config: { useRerank: boolean; usePostProcess: boolean; withAgent: boolean };
}

export function createEvalRunner(opts: EvalRunnerOptions) {
  const { store, embedder, reranker, topK = 10 } = opts;

  /** 检索函数：返回 top-k 的 docId 列表（可配置 rerank/后处理） */
  function makeRetrieve(useRerank: boolean, usePostProcess: boolean) {
    return async (question: string): Promise<string[]> => {
      const search = new HybridSearch(
        store,
        (t) => embedder.embed([t]).then((v) => v[0]),
        useRerank ? reranker : undefined,
      );
      let results = await search.search({ query: question, topK: topK * 2 });
      if (usePostProcess) {
        const processed = postProcess(results, { minScore: 0.2 });
        results = processed.results;
      }
      return results.slice(0, topK).map((r) => r.docId);
    };
  }

  /** 跑一轮评估 */
  async function run(config: EvalRunConfig, items: EvalItem[]): Promise<EvalRunResult> {
    const retrieve = makeRetrieve(!!config.useRerank, !!config.usePostProcess);

    // 检索指标（不依赖 LLM）
    const retrieval = await computeRetrieval(items, retrieve);

    // 回答指标（可选，依赖 agent）
    let accuracy = { accuracy: 0, details: [] as EvalMetrics['details'] };
    if (config.withAgent && config.agentAnswer) {
      accuracy = await computeAnswerAccuracy(items, config.agentAnswer);
    }

    const metrics = aggregateMetrics(retrieval, accuracy);
    return {
      name: config.name,
      metrics,
      config: { useRerank: !!config.useRerank, usePostProcess: !!config.usePostProcess, withAgent: !!config.withAgent },
    };
  }

  return { run };
}

// ---------- 指标计算（复用 metrics.ts，内部包装） ----------

async function computeRetrieval(items: EvalItem[], retrieve: (q: string) => Promise<string[]>) {
  return computeRetrievalMetrics(items, retrieve, 10);
}

/** 打印对比表（你示例的格式） */
export function printComparison(runs: EvalRunResult[]): void {
  console.log('\n==========================================');
  console.log('RAG 评估对比表');
  console.log('==========================================');
  console.log('                 Recall@10   MRR      Accuracy');
  for (const r of runs) {
    const m = r.metrics;
    console.log(
      `${r.name.padEnd(16)} ${fmtPct(m.recallAt10).padStart(6)}   ${fmtFloat(m.mrr).padStart(6)}   ${fmtPct(m.accuracy).padStart(6)}`,
    );
  }
  console.log('==========================================');
}

/** 历史结果存储（追加到 eval_history.json） */
export function saveHistory(run: EvalRunResult, historyPath: string): void {
  let history: (EvalRunResult & { timestamp: string })[] = [];
  if (fs.existsSync(historyPath)) {
    try {
      history = JSON.parse(fs.readFileSync(historyPath, 'utf-8'));
    } catch {
      history = [];
    }
  }
  history.push({ ...run, timestamp: new Date().toISOString() });
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));
  console.log(`[eval] 已保存到 ${historyPath}`);
}
