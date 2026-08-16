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
  for (const q of ['公司的远程办公制度是什么？', '远程办公每周最多几天？']) {
    const results = await search.search({ query: q, topK: 5 });
    console.log(`query="${q}"`);
    results.forEach((r, i) => console.log(`  #${i + 1} [${r.score.toFixed(3)}] ${r.title} — ${r.content.slice(0, 40)}`));
  }
  store.close();
}
main();
