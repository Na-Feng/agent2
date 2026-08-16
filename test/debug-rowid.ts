/**
 * 诊断 chunks 表结构 + FTS5 rowid 关联问题。
 */

import Database from 'better-sqlite3';
import path from 'node:path';

const db = new Database(path.join(process.cwd(), 'data', 'kb.db'), { readonly: true });

console.log('[debug] chunks 表结构:');
const cols = db.prepare(`PRAGMA table_info(chunks)`).all() as { name: string; pk: number }[];
cols.forEach((c) => console.log(`  ${c.name} pk=${c.pk}`));

console.log('\n[debug] chunks 前 3 行:');
const rows = db.prepare(`SELECT rowid, id, doc_id, chunk_index, substr(content,1,20) AS content FROM chunks LIMIT 3`).all() as { rowid: number; id: string; doc_id: string; chunk_index: number; content: string }[];
rows.forEach((r) => console.log(`  rowid=${r.rowid} id=${r.id} doc=${r.doc_id} idx=${r.chunk_index} content="${r.content}"`));

console.log('\n[debug] FTS5 JOIN 测试:');
const fts = db.prepare(
  `SELECT fts.rowid AS fts_rowid, c.rowid AS c_rowid, c.id AS c_id, substr(c.content,1,20) AS content
   FROM chunks_fts fts JOIN chunks c ON c.rowid = fts.rowid
   WHERE chunks_fts MATCH ? LIMIT 3`
).all('故障') as { fts_rowid: number; c_rowid: number; c_id: string; content: string }[];
fts.forEach((r) => console.log(`  fts_rowid=${r.fts_rowid} c_rowid=${r.c_rowid} c_id=${r.c_id} content="${r.content}"`));

db.close();
