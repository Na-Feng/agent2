/**
 * 初始化脚本：建库 + 索引样例数据 + 验证检索。
 *
 * 运行：tsx src/search/init.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from './sqlite-store';
import { createModelScopeEmbedder } from './embedder';
import { Indexer } from './indexer';
import { HybridSearch } from './search';
import { buildSampleDocuments } from './sample-data';

async function main() {
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);

  const embedder = createModelScopeEmbedder({
    apiKey: process.env.MODELSCOPE_API_KEY ?? '',
    baseUrl: process.env.MODELSCOPE_BASE_URL,
  });
  if (!process.env.MODELSCOPE_API_KEY) {
    throw new Error('缺少 MODELSCOPE_API_KEY（请在 .env 配置魔搭 key）');
  }

  // 建库
  console.log(`[init] 数据库: ${dbPath}`);
  if (store.countChunks() > 0) {
    console.log('[init] 已存在数据，跳过索引');
  } else {
    const indexer = new Indexer(store, embedder);
    const docs = buildSampleDocuments();
    for (const doc of docs) {
      const r = await indexer.indexDocument(doc);
      console.log(`[init] 已索引: ${doc.title} (${r.chunkCount} chunks)`);
    }
    console.log(`[init] 共 ${store.countChunks()} chunks`);
  }

  // 验证检索
  const search = new HybridSearch(store, (text) => embedder.embed([text]).then((v) => v[0]));
  const queries = ['X200 故障代码 E1 怎么处理', '年假有几天', '出差住宿报销标准'];
  for (const q of queries) {
    console.log(`\n[search] "${q}"`);
    const results = await search.search({ query: q, topK: 3 });
    for (const r of results) {
      console.log(`  [${r.score.toFixed(3)}] ${r.title} — ${r.section ?? '无章节'}${r.page ? ` p${r.page}` : ''}`);
      console.log(`      ${r.content.slice(0, 80)}...`);
    }
  }

  store.close();
}

main().catch((err) => {
  console.error('[init] 异常:', err);
  process.exit(1);
});
