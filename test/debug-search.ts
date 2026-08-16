/**
 * 检索诊断：观察向量路 / BM25 路各自的 top 结果与分数，验证 RRF 融合是否有效。
 *
 * 运行：tsx test/debug-search.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { HybridSearch } from '../src/search/search';

async function main() {
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({
    apiKey: process.env.MODELSCOPE_API_KEY ?? '',
    baseUrl: process.env.MODELSCOPE_BASE_URL,
  });

  console.log(`[debug] chunks: ${store.countChunks()}`);

  // 1. 向量路单独诊断：query 向量 vs 全部 chunk 的余弦
  const query = 'X200 故障代码 E1 怎么处理';
  console.log(`\n[向量路] query="${query}"`);
  const qvec = await embedder.embed([query]).then((v) => v[0]);
  const all = store.getAllChunks();
  const scored = all
    .map((c) => ({ c, s: cosineScore(qvec, c.embedding) }))
    .sort((a, b) => b.s - a.s);
  scored.slice(0, 5).forEach((x, i) => {
    console.log(`  #${i + 1} [${x.s.toFixed(4)}] ${x.c.title} — ${x.c.content.slice(0, 40)}`);
  });

  // 2. BM25 路单独诊断
  console.log(`\n[BM25 路] query="${query}"`);
  const fts = store.searchFts(query, 5);
  fts.forEach((r, i) => {
    const c = all.find((x) => x.id === r.chunkId);
    console.log(`  #${i + 1} [${r.score.toFixed(4)}] ${c?.title} — ${c?.content.slice(0, 40)}`);
  });

  // 3. 混合检索（debug 打印两路）
  console.log('\n[混合检索 debug]');
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]));
  const results = await search.search({ query, topK: 3, debug: true });
  console.log('\n[最终融合]');
  results.forEach((r, i) => {
    console.log(`  #${i + 1} [rrf=${r.score.toFixed(4)} vec=${r.vectorScore?.toFixed(4)} bm25=${r.bm25Score?.toFixed(4)}] ${r.title} — ${r.content.slice(0, 40)}`);
  });

  store.close();
}

function cosineScore(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

main().catch((err) => {
  console.error('[debug] 异常:', err);
  process.exit(1);
});
