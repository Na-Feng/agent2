/**
 * 在线指标聚合：从查询日志（queries.ndjson）算生产看板指标。
 *
 * 指标定义（在线 ≈ 离线代理）：
 *   CTR@10    —— 用户点击引用的查询占比 ≈ Recall@10 代理
 *                （点击的引用文档 = 用户认为相关的文档）
 *   MRR-近似  —— 用户点击的第一个引用在 retrieved 中的排名倒数
 *                （点击位置 ≈ 第一个相关文档位置）
 *   Feedback  —— 点赞率 up/(up+down) ≈ Accuracy 代理
 *   无点击率   —— 没点任何引用的查询占比（检索质量差/回答自含信号）
 *   平均耗时   —— agent 回答耗时（性能健康）
 *
 * 用法：
 *   tsx rag_eval/online-metrics.ts            # 读默认日志
 *   tsx rag_eval/online-metrics.ts <file>     # 读指定日志
 */

import type { QueryLogEntry } from '../src/logging/query-log';

export interface OnlineMetrics {
  total_queries: number;
  /** 有用户行为（点击/反馈）的查询数 */
  interacted: number;
  /** CTR@10：点击了引用的查询占比 */
  ctr_at_10: number;
  /** MRR 近似：点击的第一个引用排名倒数均值 */
  mrr_approx: number;
  /** 点赞率 */
  feedback_up_rate: number;
  up_count: number;
  down_count: number;
  /** 无点击率 */
  no_click_rate: number;
  /** 平均耗时 ms */
  avg_took_ms: number;
  /** 引用验证分布 */
  verdict_distribution: Record<string, number>;
  /** 引用 unsupported 占比（幻觉信号） */
  unsupported_rate: number;
}

/** 从日志文件计算在线指标 */
export function computeOnlineMetrics(records: QueryLogEntry[]): OnlineMetrics {
  const total = records.length;
  let clicked = 0;
  let mrrSum = 0;
  let up = 0;
  let down = 0;
  let noClick = 0;
  let tookSum = 0;
  let tookCount = 0;
  const verdictCount: Record<string, number> = {};
  let unsupported = 0;
  let verdictTotal = 0;

  for (const rec of records) {
    // 耗时
    if (rec.took_ms > 0) {
      tookSum += rec.took_ms;
      tookCount++;
    }

    // 引用验证分布
    for (const v of rec.verdicts ?? []) {
      verdictCount[v.verdict] = (verdictCount[v.verdict] ?? 0) + 1;
      verdictTotal++;
      if (v.verdict === 'unsupported') unsupported++;
    }

    // 用户行为（第二段合并后的记录才有 clicked/feedback）
    if (rec.clicked) {
      clicked++;
      // MRR 近似：点击的引用在 retrieved 中的排名
      const markerIdx = rec.citations?.findIndex((c) => c.marker === rec.clicked) ?? -1;
      if (markerIdx >= 0) {
        mrrSum += 1 / (markerIdx + 1);
      }
    } else {
      noClick++;
    }
    if (rec.feedback === 'up') up++;
    if (rec.feedback === 'down') down++;
  }

  const interacted = clicked + up + down;
  return {
    total_queries: total,
    interacted,
    ctr_at_10: total ? clicked / total : 0,
    mrr_approx: clicked ? mrrSum / clicked : 0,
    feedback_up_rate: up + down ? up / (up + down) : 0,
    up_count: up,
    down_count: down,
    no_click_rate: total ? noClick / total : 0,
    avg_took_ms: tookCount ? Math.round(tookSum / tookCount) : 0,
    verdict_distribution: verdictCount,
    unsupported_rate: verdictTotal ? unsupported / verdictTotal : 0,
  };
}

/** 打印看板 */
export function printOnlineMetrics(m: OnlineMetrics): void {
  console.log('\n==========================================');
  console.log('在线指标看板（生产日志聚合）');
  console.log('==========================================');
  console.log(`  查询总数      ${m.total_queries}`);
  console.log(`  有交互        ${m.interacted}`);
  console.log(`  CTR@10       ${fmtPct(m.ctr_at_10)}   (≈ Recall@10 代理)`);
  console.log(`  MRR 近似      ${m.mrr_approx.toFixed(2)}   (≈ MRR 代理)`);
  console.log(`  反馈率        ${fmtPct(m.feedback_up_rate)}   (${m.up_count}👍 / ${m.down_count}👎)`);
  console.log(`  无点击率      ${fmtPct(m.no_click_rate)}`);
  console.log(`  平均耗时      ${m.avg_took_ms.toFixed(0)} ms`);
  console.log(`  引用验证      ${JSON.stringify(m.verdict_distribution)}`);
  console.log(`  不支持引用率  ${fmtPct(m.unsupported_rate)}   (幻觉信号)`);
  console.log('==========================================');
}

function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}
