/**
 * CI 回归门禁：每次改动自动跑评估，指标下降超阈值就阻断合并。
 *
 * 流程：
 *   1. 跑评估（复用 runner）
 *   2. 与基线（eval_history.json 中同配置的最新结果）对比
 *   3. 任一指标下降超过阈值（默认 2 个百分点）→ 输出对比 + exit 1（阻断）
 *   4. 未超 → 输出对比 + exit 0（放行）
 *
 * 用法：
 *   tsx rag_eval/gate.ts                    # 跑默认评估（EVAL_SMALL=1 小规模）
 *   tsx rag_eval/gate.ts --threshold 3      # 阈值 3%
 *
 * CI 集成（GitHub Action / 本地脚本）：
 *   npx tsx rag_eval/gate.ts || exit 1
 */

import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { createEvalRunner, printComparison, type EvalRunResult } from './runner';
import { manualEvalItems, generateEvalItemsFromDocs, type EvalItem } from './dataset';
import { createProvider } from '../src/llm/provider';

export interface GateConfig {
  /** 指标下降阈值（百分点），默认 2 */
  threshold?: number;
  /** 只比较的配置名（默认 ["+ 后处理"]，最完整配置） */
  compareConfig?: string;
  /** 基线历史文件 */
  historyPath?: string;
}

export interface GateResult {
  passed: boolean;
  current: EvalRunResult;
  baseline: EvalRunResult | null;
  drops: { metric: string; baseline: number; current: number; drop: number }[];
}

/** 对比当前结果与基线，判定是否回归 */
export function checkRegression(current: EvalRunResult, baseline: EvalRunResult | null, threshold: number): GateResult {
  if (!baseline) {
    return { passed: true, current, baseline: null, drops: [] };
  }

  const cm = current.metrics;
  const bm = baseline.metrics;
  const drops: GateResult['drops'] = [];

  const checkMetric = (name: string, b: number, c: number) => {
    const drop = b - c; // 正 = 下降
    if (drop > threshold / 100) {
      drops.push({ metric: name, baseline: b, current: c, drop });
    }
  };
  checkMetric('Recall@10', bm.recallAt10, cm.recallAt10);
  checkMetric('MRR', bm.mrr, cm.mrr);
  checkMetric('Accuracy', bm.accuracy, cm.accuracy);

  return { passed: drops.length === 0, current, baseline, drops };
}

/** 从历史文件找最新同配置的基线 */
export function findLatestBaseline(historyPath: string, configName: string): EvalRunResult | null {
  if (!fs.existsSync(historyPath)) return null;
  try {
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf-8')) as (EvalRunResult & { timestamp?: string })[];
    // 找同配置名的最近一条
    const matches = history.filter((h) => h.name === configName);
    if (!matches.length) return null;
    matches.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
    return matches[0];
  } catch {
    return null;
  }
}

// ---- CLI 入口 ----
const isMain = process.argv[1] && (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop() ?? ''));
if (isMain) {
  const thresholdArg = process.argv.find((a) => a.startsWith('--threshold'));
  const threshold = thresholdArg ? Number(thresholdArg.split('=')[1] ?? 2) : 2;
  const compareConfig = process.argv.find((a) => a.startsWith('--config'))?.split('=')[1] ?? '+ 后处理';

  const MS_KEY = process.env.MODELSCOPE_API_KEY ?? '';
  const SF_KEY = process.env.SILICONFLOW_API_KEY ?? '';
  if (!MS_KEY || !SF_KEY) {
    console.error('缺少 MODELSCOPE_API_KEY / SILICONFLOW_API_KEY');
    process.exit(2);
  }

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: SF_KEY });

  // 评估集
  const docs = store.listDocuments();
  const resolveDocId = (key: string): string => docs.find((d) => d.title.includes(key))?.id ?? '';
  const manualRaw = manualEvalItems();
  const manual: EvalItem[] = manualRaw.map((item) => ({
    ...item,
    relevant_doc_ids: item.relevant_doc_ids.map((key) => resolveDocId(key)).filter(Boolean),
  }));

  // 评估集：手工 + LLM 生成 + 回流数据
  const items = [...manual];
  const datasetPath = path.join(process.cwd(), 'rag_eval', 'dataset.json');
  if (fs.existsSync(datasetPath)) {
    try {
      const reflowed = JSON.parse(fs.readFileSync(datasetPath, 'utf-8')) as EvalItem[];
      items.push(...reflowed);
    } catch {
      /* 忽略损坏 */
    }
  }
  const hasProvider = process.env.LLM_BASE_URL && process.env.LLM_API_KEY && process.env.LLM_MODEL;
  if (hasProvider) {
    const provider = createProvider({
      baseUrl: process.env.LLM_BASE_URL!,
      apiKey: process.env.LLM_API_KEY!,
      protocol: 'openai-chat',
    });
    const generated = await generateEvalItemsFromDocs(store, { provider, model: process.env.LLM_MODEL!, perDoc: 3 });
    items.push(...generated);
  }
  console.log(`[gate] 评估集 ${items.length} 条`);

  // 跑最完整配置
  const runner = createEvalRunner({ store, embedder, reranker, topK: 10 });
  const current = await runner.run({ name: compareConfig, useRerank: true, usePostProcess: true }, items);

  // 对比基线
  const historyPath = path.join(process.cwd(), 'rag_eval', 'eval_history.json');
  const baseline = findLatestBaseline(historyPath, compareConfig);
  const result = checkRegression(current, baseline, threshold);

  // 输出
  printComparison([current]);
  if (result.passed) {
    console.log(`\n[gate] ✅ 通过（与基线 ${baseline ? '对比' : '首次运行，无基线'}，下降阈值 ${threshold}%）`);
    process.exit(0);
  } else {
    console.log(`\n[gate] ❌ 阻断：指标下降超阈值 ${threshold}%`);
    for (const d of result.drops) {
      console.log(`  ${d.metric}: ${(d.baseline * 100).toFixed(1)}% → ${(d.current * 100).toFixed(1)}% (↓${(d.drop * 100).toFixed(1)}%)`);
    }
    process.exit(1);
  }
}
