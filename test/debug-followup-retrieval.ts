import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

async function main() {
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY! });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY! });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  for (const q of [
    '公司的考勤制度里迟到怎么处理？ 那远程办公的呢', // 拼接 query（现状）
    '那远程办公的呢',                                  // 原始追问
    '远程办公的考勤迟到怎么处理',                       // 理想改写
  ]) {
    const rs = await search.search({ query: q, topK: 5 });
    console.log(`\nQ: "${q}"`);
    rs.forEach((r, i) => console.log(`  ${i + 1}. [${r.score.toFixed(3)}] 《${r.title}》${r.sectionPath ? ' / ' + r.sectionPath.join('/') : ''}`));
  }
  store.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
