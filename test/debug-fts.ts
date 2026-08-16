/**
 * FTS5 诊断：直接测 MATCH 查询行为，找出为什么 BM25 路返回空。
 *
 * 运行：tsx test/debug-fts.ts
 */

import 'dotenv/config';
import path from 'node:path';
import Database from 'better-sqlite3';

async function main() {
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const db = new Database(dbPath, { readonly: true });

  console.log('[debug] FTS5 分词行为');
  console.log('--- 1. 直接 MATCH 完整查询（新表 chunks_fts_uni + chunks_fts_tri） ---');
  const queries = [
    'X200 故障代码 E1 怎么处理',
    '故障代码',
    'E1',
    'X200',
    '故障',
    '年假',
    '报销',
  ];
  for (const q of queries) {
    for (const table of ['chunks_fts_uni', 'chunks_fts_tri']) {
      try {
        const rows = db
          .prepare(`SELECT c.id, -bm25(${table}) AS score, substr(c.content,1,30) AS content
                    FROM ${table} JOIN chunks c ON c.rowid = ${table}.rowid
                    WHERE ${table} MATCH ? ORDER BY score DESC LIMIT 2`)
          .all(`"${q}"`) as { id: string; score: number; content: string }[];
        console.log(`  ${table} "${q}" → ${rows.length} 行`);
        rows.slice(0, 1).forEach((r) => console.log(`    [${r.score.toFixed(3)}] ${r.content}`));
      } catch (e) {
        console.log(`  ${table} "${q}" → 错误: ${(e as Error).message}`);
      }
    }
  }

  console.log('\n--- 2. FTS5 表清单 ---');
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[];
  tables.forEach((t) => console.log(`  ${t.name}`));

  db.close();
}

main().catch((err) => {
  console.error('[debug] 异常:', err);
  process.exit(1);
});
