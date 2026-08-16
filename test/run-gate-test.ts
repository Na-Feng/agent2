/**
 * CI 回归门禁测试：验证 checkRegression / findLatestBaseline。
 *
 * 运行：tsx test/run-gate-test.ts
 */

import path from 'node:path';
import fs from 'node:fs';
import { checkRegression, findLatestBaseline } from '../rag_eval/gate';
import type { EvalRunResult } from '../rag_eval/runner';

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

function makeRun(name: string, metrics: { recall: number; mrr: number; accuracy: number }): EvalRunResult {
  return {
    name,
    metrics: {
      recallAt10: metrics.recall,
      mrr: metrics.mrr,
      accuracy: metrics.accuracy,
      details: [],
    },
    config: { useRerank: true, usePostProcess: true, withAgent: false },
  };
}

async function main() {
  // ---- 用例 1：无基线 → 放行 ----
  console.log('\n[用例1] 无基线 → 放行');
  {
    const current = makeRun('+ 后处理', { recall: 0.9, mrr: 0.8, accuracy: 0.8 });
    const r = checkRegression(current, null, 2);
    check('passed=true', r.passed);
    check('drops 空', r.drops.length === 0);
  }

  // ---- 用例 2：指标未降 → 放行 ----
  console.log('\n[用例2] 未下降 → 放行');
  {
    const baseline = makeRun('+ 后处理', { recall: 0.9, mrr: 0.8, accuracy: 0.8 });
    const current = makeRun('+ 后处理', { recall: 0.92, mrr: 0.82, accuracy: 0.85 }); // 提升
    const r = checkRegression(current, baseline, 2);
    check('passed=true', r.passed);
    check('drops 空', r.drops.length === 0);
  }

  // ---- 用例 3：Recall 下降超阈值 → 阻断 ----
  console.log('\n[用例3] Recall 下降 5% → 阻断');
  {
    const baseline = makeRun('+ 后处理', { recall: 0.9, mrr: 0.8, accuracy: 0.8 });
    const current = makeRun('+ 后处理', { recall: 0.85, mrr: 0.8, accuracy: 0.8 }); // -5%
    const r = checkRegression(current, baseline, 2);
    check('passed=false', !r.passed);
    check('drops 含 Recall', r.drops.some((d) => d.metric === 'Recall@10'));
    check('下降量 5%', Math.abs(r.drops[0]!.drop - 0.05) < 0.001, `drop=${r.drops[0]?.drop}`);
  }

  // ---- 用例 4：小幅下降（1% < 阈值 2%）→ 放行 ----
  console.log('\n[用例4] 下降 1% < 阈值 2% → 放行');
  {
    const baseline = makeRun('+ 后处理', { recall: 0.9, mrr: 0.8, accuracy: 0.8 });
    const current = makeRun('+ 后处理', { recall: 0.89, mrr: 0.8, accuracy: 0.8 }); // -1%
    const r = checkRegression(current, baseline, 2);
    check('passed=true', r.passed);
  }

  // ---- 用例 5：MRR 下降 → 阻断 ----
  console.log('\n[用例5] MRR 下降 → 阻断');
  {
    const baseline = makeRun('+ 后处理', { recall: 0.9, mrr: 0.8, accuracy: 0.8 });
    const current = makeRun('+ 后处理', { recall: 0.9, mrr: 0.7, accuracy: 0.8 }); // MRR -10%
    const r = checkRegression(current, baseline, 2);
    check('passed=false', !r.passed);
    check('drops 含 MRR', r.drops.some((d) => d.metric === 'MRR'));
  }

  // ---- 用例 6：findLatestBaseline ----
  console.log('\n[用例6] findLatestBaseline（取最新同配置）');
  {
    const historyPath = path.join(process.cwd(), 'rag_eval', 'test-history.json');
    fs.writeFileSync(
      historyPath,
      JSON.stringify([
        { ...makeRun('Baseline', { recall: 0.7, mrr: 0.6, accuracy: 0.7 }), timestamp: '2026-08-01T00:00:00Z' },
        { ...makeRun('+ 后处理', { recall: 0.9, mrr: 0.8, accuracy: 0.8 }), timestamp: '2026-08-01T00:00:00Z' },
        { ...makeRun('+ 后处理', { recall: 0.95, mrr: 0.85, accuracy: 0.85 }), timestamp: '2026-08-02T00:00:00Z' }, // 最新
      ]),
    );
    const baseline = findLatestBaseline(historyPath, '+ 后处理');
    check('取到最新 + 后处理', baseline?.metrics.recallAt10 === 0.95, `recall=${baseline?.metrics.recallAt10}`);
    fs.rmSync(historyPath);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
