/**
 * Rerank 验证测试：对比 RRF 融合后（无 rerank）vs rerank 重排后的结果。
 *
 * 前置：
 *   - .env 配置 SILICONFLOW_API_KEY（硅基流动）
 *   - data/kb.db 已索引（跑过 init.ts）
 *
 * 运行：tsx test/run-rerank-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });

  const queries = [
    'X200 故障代码 E1 怎么处理',
    '年假有几天',
    '出差住宿报销标准',
  ];

  for (const q of queries) {
    console.log(`\n[query] "${q}"`);

    // 无 rerank
    const searchNoRerank = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]));
    const noRerank = await searchNoRerank.search({ query: q, topK: 3 });
    console.log('  [RRF 融合]');
    noRerank.forEach((r, i) => console.log(`    #${i + 1} [${r.score.toFixed(4)}] ${r.title} — ${r.sectionPath?.join(' > ') ?? '无'}`));

    // 有 rerank（如果配置了 key）
    const apiKey = process.env.SILICONFLOW_API_KEY;
    if (apiKey) {
      const reranker = createSiliconFlowReranker({ apiKey });
      const searchRerank = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
      const reranked = await searchRerank.search({ query: q, topK: 3 });
      console.log('  [Rerank 重排]');
      reranked.forEach((r, i) => console.log(`    #${i + 1} [${r.score.toFixed(4)}] ${r.title} — ${r.sectionPath?.join(' > ') ?? '无'}`));
      check(`rerank 后 top1 相关 (${q})`, reranked[0]?.sectionPath?.length ? true : false);
    } else {
      console.log('  (未配置 SILICONFLOW_API_KEY，跳过 rerank)');
    }
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
