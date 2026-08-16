/**
 * 看板指标 API：读查询日志 → 在线指标 + 趋势。
 *
 * GET /api/metrics
 * 返回：
 *   {
 *     metrics: 当前聚合（CTR@10 / MRR / 反馈率 / 耗时 / 引用验证分布）,
 *     trend: 按天聚合的趋势（查询数 / CTR / 平均耗时）
 *   }
 */

import { NextRequest } from 'next/server';
import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';

dotenv.config({ path: path.join(process.cwd(), '..', '.env') });

import { QueryLogger } from '@backend/logging/query-log';
import { computeOnlineMetrics } from '@raeval/online-metrics';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const logPath = path.join(process.cwd(), '..', 'rag_eval', 'logs', 'queries.ndjson');
    const logger = new QueryLogger({ filePath: logPath });
    const records = await logger.readAll();

    const metrics = computeOnlineMetrics(records);

    // 按天聚合趋势
    const byDay = new Map<string, { count: number; ctr: number; mrr: number; took: number; tookN: number }>();
    for (const rec of records) {
      const day = (rec.timestamp ?? '').slice(0, 10);
      if (!day) continue;
      const agg = byDay.get(day) ?? { count: 0, ctr: 0, mrr: 0, took: 0, tookN: 0 };
      agg.count++;
      if (rec.clicked) agg.ctr++;
      if (rec.took_ms > 0) {
        agg.took += rec.took_ms;
        agg.tookN++;
      }
      byDay.set(day, agg);
    }
    const trend = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, agg]) => ({
        day,
        queries: agg.count,
        ctr: agg.count ? agg.ctr / agg.count : 0,
        avgTookMs: agg.tookN ? Math.round(agg.took / agg.tookN) : 0,
      }));

    return Response.json({ metrics, trend, totalLogs: records.length });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : '指标读取失败' }, { status: 500 });
  }
}
