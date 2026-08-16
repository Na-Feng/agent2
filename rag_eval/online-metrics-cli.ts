/**
 * 在线指标 CLI 入口（与 web 打包隔离）。
 *
 * 用法：
 *   npx tsx rag_eval/online-metrics-cli.ts            # 读默认日志
 *   npx tsx rag_eval/online-metrics-cli.ts <file>     # 读指定日志
 */

import fs from 'node:fs';
import path from 'node:path';
import { computeOnlineMetrics, printOnlineMetrics } from './online-metrics';
import { QueryLogger } from '../src/logging/query-log';

async function main() {
  const filePath = process.argv[2] ?? path.join(process.cwd(), 'rag_eval', 'logs', 'queries.ndjson');
  if (!fs.existsSync(filePath)) {
    console.error(`日志文件不存在: ${filePath}`);
    process.exit(1);
  }
  const logger = new QueryLogger({ filePath });
  const records = await logger.readAll();
  const metrics = computeOnlineMetrics(records);
  printOnlineMetrics(metrics);
}

main().catch((err) => {
  console.error('[online-metrics] 异常:', err);
  process.exit(1);
});
