/**
 * 给演示日志加用户行为（模拟点击引用/点赞），让看板有交互指标。
 *
 * 运行：tsx test/seed-feedback.ts
 */

import path from 'node:path';
import { QueryLogger } from '../src/logging/query-log';

async function main() {
  const logPath = path.join(process.cwd(), 'rag_eval', 'logs', 'queries.ndjson');
  const logger = new QueryLogger({ filePath: logPath });
  const records = await logger.readAll();
  console.log(`[seed] 日志 ${records.length} 条`);

  let updated = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    // 模拟：前 6 条点击第一个引用 + 点赞，1 条点踩，1 条无交互
    const update: { clicked?: string; feedback?: 'up' | 'down' } = {};
    if (i < 5) {
      update.clicked = '[1]';
      update.feedback = 'up';
    } else if (i === 5) {
      update.clicked = '[1]';
      update.feedback = 'down';
    }
    // 跳过无交互的（食堂菜谱拒答那条 i=4 给 up 但无点击？—— 保留多样性）
    if (Object.keys(update).length) {
      await logger.updateFeedback(rec.query_id, update);
      updated++;
    }
  }
  console.log(`[seed] 更新 ${updated} 条用户行为`);

  // 验证
  const after = await logger.readAll();
  const clicked = after.filter((r) => r.clicked).length;
  const up = after.filter((r) => r.feedback === 'up').length;
  const down = after.filter((r) => r.feedback === 'down').length;
  console.log(`[seed] 点击 ${clicked} / 点赞 ${up} / 点踩 ${down}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
