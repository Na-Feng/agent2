import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

async function main() {
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  const q = 'X200 故障代码 E1 是什么问题？';
  const results = await search.search({ query: q, topK: 5 });
  console.log('检索结果:');
  results.forEach((r, i) => console.log(`  #${i + 1} [${r.score.toFixed(4)}] ${r.title} — ${r.content.slice(0, 40)}`));
  console.log(`maxScore=${results.length ? Math.max(...results.map(r => r.score)) : 0}`);
  store.close();
}
main();
