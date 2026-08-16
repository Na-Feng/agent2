/**
 * RAG 评估指标。
 *
 *   Recall@k —— 检索召回率：top-k 结果中命中相关文档的比例
 *               （衡量"该召回的召回了没有"，检索的核心指标）
 *   MRR      —— 排序质量：第一个相关文档排名的倒数均值
 *               （衡量"相关文档排得多靠前"）
 *   Accuracy —— 回答质量：期望关键词在回答中的覆盖率（关键词覆盖判定）
 *
 * 指标分层：
 *   - 检索指标（Recall/MRR）不依赖 LLM，快，每次改动都跑
 *   - 回答指标（Accuracy）依赖 agent 回答，慢，可配置
 */

import type { EvalItem } from './dataset';

export interface EvalMetrics {
  recallAt10: number;
  mrr: number;
  accuracy: number;
  /** 各条明细（调试用） */
  details: {
    question: string;
    recall: boolean;
    mrrContribution: number;
    keywordsCovered: string[];
    keywordsMissing: string[];
  }[];
}

/**
 * 计算检索指标（Recall@k / MRR）。
 * @param items 评估集
 * @param retrieve 检索函数：返回 top-k 结果的 docId 列表
 * @param k Recall 的 k（默认 10）
 */
export async function computeRetrievalMetrics(
  items: EvalItem[],
  retrieve: (question: string) => Promise<string[]>,
  k = 10,
): Promise<{ recallAt10: number; mrr: number; details: EvalMetrics['details'] }> {
  let recallSum = 0;
  let mrrSum = 0;
  const details: EvalMetrics['details'] = [];

  for (const item of items) {
    const retrieved = await retrieve(item.question);
    // Recall@k：top-k 中命中相关文档的比例
    const relevant = item.relevant_doc_ids;
    const hits = relevant.filter((id) => retrieved.slice(0, k).includes(id));
    const recall = relevant.length ? hits.length / relevant.length : 0;
    recallSum += recall;

    // MRR：第一个相关文档的排名倒数
    let mrr = 0;
    for (let i = 0; i < retrieved.length; i++) {
      if (relevant.includes(retrieved[i])) {
        mrr = 1 / (i + 1);
        break;
      }
    }
    mrrSum += mrr;

    details.push({
      question: item.question,
      recall: recall > 0,
      mrrContribution: mrr,
      keywordsCovered: [],
      keywordsMissing: [],
    });
  }

  return {
    recallAt10: recallSum / items.length,
    mrr: mrrSum / items.length,
    details,
  };
}

/**
 * 计算回答质量（Accuracy，关键词覆盖判定）。
 * @param items 评估集
 * @param answer 回答函数：返回最终回答文本
 * @param judgeByLLM 可选：用 LLM 判定回答质量（默认关键词覆盖）
 */
export async function computeAnswerAccuracy(
  items: EvalItem[],
  answer: (question: string) => Promise<string>,
): Promise<{ accuracy: number; details: EvalMetrics['details'] }> {
  let accuracySum = 0;
  const details: EvalMetrics['details'] = [];

  for (const item of items) {
    const text = await answer(item.question);
    // 关键词覆盖：期望关键词有多少出现在回答里
    const covered = item.expected_keywords.filter((kw) => text.includes(kw));
    const score = item.expected_keywords.length ? covered.length / item.expected_keywords.length : 0;
    accuracySum += score;

    details.push({
      question: item.question,
      recall: false,
      mrrContribution: 0,
      keywordsCovered: covered,
      keywordsMissing: item.expected_keywords.filter((kw) => !covered.includes(kw)),
    });
  }

  return {
    accuracy: accuracySum / items.length,
    details,
  };
}

/** 汇总指标 */
export function aggregateMetrics(
  retrieval: { recallAt10: number; mrr: number; details: EvalMetrics['details'] },
  accuracy: { accuracy: number; details: EvalMetrics['details'] },
): EvalMetrics {
  // 合并 details（检索明细 + 回答明细）
  const mergedDetails = retrieval.details.map((rd, i) => {
    const ad = accuracy.details[i] ?? { keywordsCovered: [], keywordsMissing: [] };
    return {
      question: rd.question,
      recall: rd.recall,
      mrrContribution: rd.mrrContribution,
      keywordsCovered: ad.keywordsCovered,
      keywordsMissing: ad.keywordsMissing,
    };
  });

  return {
    recallAt10: retrieval.recallAt10,
    mrr: retrieval.mrr,
    accuracy: accuracy.accuracy,
    details: mergedDetails,
  };
}

/** 格式化百分比（如 0.82 → "82%"） */
export function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

/** 格式化小数（如 0.71） */
export function fmtFloat(v: number): string {
  return v.toFixed(2);
}
