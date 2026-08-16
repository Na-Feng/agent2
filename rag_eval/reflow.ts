/**
 * 日志回流：让离线评估集"长生不老"。
 *
 * 从生产日志（queries.ndjson）采样真实用户问题，加入离线评估集。
 * 用户点击的引用文档 → 作为 relevant_doc_ids（隐式 ground truth）。
 * 这样离线评估集从"人工 + LLM 生成"演进为"含真实用户数据"，
 * Recall/MRR 的计算始终反映真实使用场景。
 *
 * 流程：
 *   1. 读日志，筛出"有用户行为"的查询（点击/反馈）
 *   2. 采样（可配置数量，默认全部有行为的）
 *   3. 点击的引用文档 → relevant_doc_ids；反馈 down 的标记低质量
 *   4. 去重（与现有评估集 + 本次已加）
 *   5. 持久化到 rag_eval/dataset.json（追加）
 */

import fs from 'node:fs';
import path from 'node:path';
import type { QueryLogEntry } from '../src/logging/query-log';
import type { EvalItem } from './dataset';

export interface ReflowOptions {
  /** 采样上限（默认全部有行为的） */
  maxItems?: number;
  /** 只回流有明确行为的（点击或反馈） */
  onlyInteracted?: boolean; // 默认 true
  /** 输出文件（默认 rag_eval/dataset.json） */
  outputPath?: string;
  /** 已存在的评估集（去重用） */
  existingItems?: EvalItem[];
}

export interface ReflowResult {
  added: EvalItem[];
  skipped: number; // 去重跳过的
  totalLogs: number;
  interacted: number;
}

/** 从日志回流生成评估集条目 */
export function reflowFromLogs(records: QueryLogEntry[], options: ReflowOptions = {}): ReflowResult {
  const { maxItems = Infinity, onlyInteracted = true, existingItems = [] } = options;

  const interacted = onlyInteracted
    ? records.filter((r) => r.clicked || r.feedback)
    : records;

  // 已存在的问题（去重）
  const existingQuestions = new Set(existingItems.map((i) => i.question));
  // 本次已加（去重）
  const seenThisRun = new Set<string>();

  const added: EvalItem[] = [];
  let skipped = 0;

  for (const rec of interacted) {
    if (added.length >= maxItems) break;
    if (existingQuestions.has(rec.query) || seenThisRun.has(rec.query)) {
      skipped++;
      continue;
    }

    // 点击的引用 → 相关文档（从 citations 找 docId；无 docId 则用 title）
    const relevant: string[] = [];
    if (rec.clicked && rec.citations) {
      const cited = rec.citations.find((c) => c.marker === rec.clicked);
      if (cited) {
        // citations 没有 docId，用 title 作 key（评估集里 title 关键词匹配）
        relevant.push(cited.title);
      }
    }

    // expected_keywords：从回答提取（评估集的 Accuracy 用）—— 简化：用点击引用标题
    // （生产可升级：LLM 从回答提取关键词）
    const item: EvalItem = {
      question: rec.query,
      answer: '', // 生产无参考答案，留空（Accuracy 会降级为关键词覆盖）
      relevant_doc_ids: relevant,
      expected_keywords: [], // 无参考答案时不参与 Accuracy
    };

    added.push(item);
    seenThisRun.add(rec.query);
  }

  return { added, skipped, totalLogs: records.length, interacted: interacted.length };
}

/** 持久化：把回流条目追加到 dataset.json */
export function appendToDataset(items: EvalItem[], outputPath: string): void {
  let existing: EvalItem[] = [];
  if (fs.existsSync(outputPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
    } catch {
      existing = [];
    }
  }
  // 去重（按 question）
  const known = new Set(existing.map((i) => i.question));
  const fresh = items.filter((i) => !known.has(i.question));
  const merged = [...existing, ...fresh];
  fs.writeFileSync(outputPath, JSON.stringify(merged, null, 2));
}

// ---- CLI 入口 ----
const isMain = process.argv[1] && (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop() ?? ''));
if (isMain) {
  const logPath = process.argv[2] ?? path.join(process.cwd(), 'rag_eval', 'logs', 'queries.ndjson');
  const outPath = path.join(process.cwd(), 'rag_eval', 'dataset.json');
  if (!fs.existsSync(logPath)) {
    console.error(`日志文件不存在: ${logPath}`);
    process.exit(1);
  }
  const { QueryLogger } = await import('../src/logging/query-log.js');
  const logger = new QueryLogger({ filePath: logPath });
  const records = await logger.readAll();
  const result = reflowFromLogs(records);
  appendToDataset(result.added, outPath);
  console.log(`[reflow] 日志 ${result.totalLogs} 条，有交互 ${result.interacted}，新增 ${result.added.length}，去重跳过 ${result.skipped}`);
  console.log(`[reflow] 已写入 ${outPath}`);
}
