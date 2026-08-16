/**
 * 在线指标聚合测试：验证 CTR@10 / MRR 近似 / 反馈率 计算正确。
 *
 * 运行：tsx test/run-online-metrics-test.ts
 */

import { computeOnlineMetrics } from '../rag_eval/online-metrics';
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
    citations: [{ marker: '[1]', id: 1, title: 'A', sectionPath: null, page: null, verdict: 'supported', score: 0.9 }],
    verdicts: [{ marker: '[1]', verdict: 'supported', score: 0.9, title: 'A', sectionPath: null, page: null }],
    took_ms: 1000,
    clicked: null,
    feedback: null,
    ...partial,
  };
}

async function main() {
  // ---- 用例 1：构造 4 条日志（2 点击 + 1 点赞 + 1 无交互） ----
  console.log('\n[用例1] 基本聚合');
  {
    const records = [
      // 点击 [1]（citations 里第 1 个）→ MRR 贡献 1/1
      makeRecord({ clicked: '[1]' }),
      // 点击 [2]（第 2 个）→ MRR 贡献 1/2
      makeRecord({
        clicked: '[2]',
        citations: [
          { marker: '[1]', id: 1, title: 'A', sectionPath: null, page: null, verdict: 'supported', score: 0.9 },
          { marker: '[2]', id: 2, title: 'B', sectionPath: null, page: null, verdict: 'supported', score: 0.8 },
        ],
      }),
      // 无点击但点赞
      makeRecord({ feedback: 'up' }),
      // 无交互
      makeRecord({}),
    ];
    const m = computeOnlineMetrics(records);
    check('总查询 4', m.total_queries === 4, `n=${m.total_queries}`);
    check('CTR@10 = 2/4 = 50%', Math.abs(m.ctr_at_10 - 0.5) < 0.001, `ctr=${m.ctr_at_10}`);
    check('MRR 近似 = (1 + 0.5)/2 = 0.75', Math.abs(m.mrr_approx - 0.75) < 0.001, `mrr=${m.mrr_approx}`);
    check('反馈率 = 1/1 = 100%', Math.abs(m.feedback_up_rate - 1) < 0.001, `rate=${m.feedback_up_rate}`);
    check('无点击率 = 2/4 = 50%', Math.abs(m.no_click_rate - 0.5) < 0.001, `rate=${m.no_click_rate}`);
    check('平均耗时 1000ms', m.avg_took_ms === 1000, `t=${m.avg_took_ms}`);
  }

  // ---- 用例 2：verdict 分布与 unsupported 率 ----
  console.log('\n[用例2] 引用验证分布');
  {
    const records = [
      makeRecord({
        verdicts: [
          { marker: '[1]', verdict: 'supported', score: 0.9, title: 'A', sectionPath: null, page: null },
          { marker: '[2]', verdict: 'unsupported', score: 0.05, title: 'B', sectionPath: null, page: null },
        ],
      }),
      makeRecord({
        verdicts: [{ marker: '[1]', verdict: 'supported', score: 0.8, title: 'A', sectionPath: null, page: null }],
      }),
    ];
    const m = computeOnlineMetrics(records);
    check('supported 2 个', m.verdict_distribution['supported'] === 2, `${JSON.stringify(m.verdict_distribution)}`);
    check('unsupported 1 个', m.verdict_distribution['unsupported'] === 1);
    check('unsupported 率 = 1/3', Math.abs(m.unsupported_rate - 1 / 3) < 0.001, `rate=${m.unsupported_rate}`);
  }

  // ---- 用例 3：空日志 ----
  console.log('\n[用例3] 空日志');
  {
    const m = computeOnlineMetrics([]);
    check('空日志不崩', m.total_queries === 0 && m.ctr_at_10 === 0);
  }

  // ---- 用例 4：点击位置找不到（citations 缺失） ----
  console.log('\n[用例4] 点击位置找不到');
  {
    const records = [makeRecord({ clicked: '[9]' })]; // clicked 但 citations 无 [9]
    const m = computeOnlineMetrics(records);
    check('CTR 仍计入点击', m.ctr_at_10 === 1);
    check('MRR 贡献 0（找不到位置）', m.mrr_approx === 0, `mrr=${m.mrr_approx}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
