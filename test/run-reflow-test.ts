/**
 * 日志回流测试：验证采样、去重、ground truth 生成。
 *
 * 运行：tsx test/run-reflow-test.ts
 */

import path from 'node:path';
import fs from 'node:fs';
import { reflowFromLogs, appendToDataset } from '../rag_eval/reflow';
import type { QueryLogEntry } from '../src/logging/query-log';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function makeRecord(partial: Partial<QueryLogEntry>): QueryLogEntry {
  return {
    query_id: `q_${Math.random().toString(36).slice(2, 8)}`,
    query: '测试问题',
    timestamp: new Date().toISOString(),
    retrieved: [{ docId: 'doc_a', title: 'A', score: 0.9 }],
    citations: [{ marker: '[1]', id: 1, title: 'X200 用户手册', sectionPath: null, page: null, verdict: 'supported', score: 0.9 }],
    verdicts: [],
    took_ms: 1000,
    clicked: null,
    feedback: null,
    ...partial,
  };
}

async function main() {
  // ---- 用例 1：基本回流 ----
  console.log('\n[用例1] 基本回流（点击 → ground truth）');
  {
    const records = [
      // 点击 [1] → relevant 应为 X200 用户手册
      makeRecord({ query: 'X200 故障怎么处理', clicked: '[1]' }),
      // 无交互 → 默认被过滤
      makeRecord({ query: '无聊问题' }),
      // 点赞 → 算有交互
      makeRecord({ query: '保修期多久', feedback: 'up' }),
    ];
    const result = reflowFromLogs(records);
    check('有交互 2 条', result.interacted === 2, `n=${result.interacted}`);
    check('新增 2 条', result.added.length === 2, `n=${result.added.length}`);
    check('点击的 → relevant 含手册', result.added.some((i) => i.question === 'X200 故障怎么处理' && i.relevant_doc_ids.includes('X200 用户手册')));
    check('无交互的被过滤', !result.added.some((i) => i.question === '无聊问题'));
  }

  // ---- 用例 2：去重 ----
  console.log('\n[用例2] 去重（已有评估集 + 本次重复）');
  {
    const records = [
      makeRecord({ query: '保修期多久', clicked: '[1]' }),
      makeRecord({ query: '保修期多久', clicked: '[1]' }), // 重复
      makeRecord({ query: '年假几天', feedback: 'up' }),
    ];
    const existing = [{ question: '年假几天', answer: '', relevant_doc_ids: [], expected_keywords: [] }];
    const result = reflowFromLogs(records, { existingItems: existing });
    check('新增 1 条（1 重复 + 1 已存在跳过）', result.added.length === 1, `n=${result.added.length}`);
    check('新增的是"保修期多久"', result.added[0]?.question === '保修期多久');
    check('跳过 2 条', result.skipped === 2, `s=${result.skipped}`);
  }

  // ---- 用例 3：maxItems 限制 ----
  console.log('\n[用例3] 采样上限');
  {
    const records = [
      makeRecord({ query: '问题1', clicked: '[1]' }),
      makeRecord({ query: '问题2', clicked: '[1]' }),
      makeRecord({ query: '问题3', clicked: '[1]' }),
    ];
    const result = reflowFromLogs(records, { maxItems: 2 });
    check('只取 2 条', result.added.length === 2, `n=${result.added.length}`);
  }

  // ---- 用例 4：appendToDataset 持久化去重 ----
  console.log('\n[用例4] 持久化去重');
  {
    const outPath = path.join(process.cwd(), 'rag_eval', 'test-dataset.json');
    if (fs.existsSync(outPath)) fs.rmSync(outPath);
    appendToDataset([{ question: 'A', answer: '', relevant_doc_ids: [], expected_keywords: [] }], outPath);
    appendToDataset([{ question: 'A', answer: '', relevant_doc_ids: [], expected_keywords: [] }, { question: 'B', answer: '', relevant_doc_ids: [], expected_keywords: [] }], outPath);
    const content = JSON.parse(fs.readFileSync(outPath, 'utf-8')) as { question: string }[];
    check('持久化去重（A 只存一次）', content.length === 2, `n=${content.length}`);
    fs.rmSync(outPath);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
