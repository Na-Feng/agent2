import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { HybridSearch } from '../src/search/search';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-agent-prefetch-'));
  const dbPath = path.join(dir, 'kb.db');
  const store = new SQLiteStore(dbPath);
  store.insertDocument(
    {
      id: 'doc-1',
      title: '差旅制度',
      knowledgeBase: '企业制度',
      source: 'test',
      totalChunks: 1,
      createdAt: new Date().toISOString(),
      contentHash: null,
      version: 1,
    },
    [{
      id: 'chunk-1',
      docId: 'doc-1',
      title: '差旅制度',
      knowledgeBase: '企业制度',
      section: '报销',
      sectionPath: ['差旅制度', '报销'],
      page: 1,
      chunkIndex: 0,
      content: '差旅报销需要主管审批。',
      embedding: new Float32Array([1, 0]),
    }],
  );

  const search = new HybridSearch(
    store,
    async () => new Float32Array([1, 0]),
  );
  const prefetch = await search.prefetchBm25({ query: '差旅报销', topK: 1 });
  check('BM25 预热能召回候选', prefetch.results.length > 0);

  const results = await search.search({ query: '差旅报销', topK: 1, bm25Prefetch: prefetch });
  check('正式检索复用预热结果并返回文档', results[0]?.docId === 'doc-1', results[0]?.docId);
  check('正式检索保留证据内容', results[0]?.content === '差旅报销需要主管审批。');

  const rewrittenResults = await search.search({ query: '额度上限', topK: 1, bm25Prefetch: prefetch });
  check('改写 Query 仍融合原始 BM25 候选', rewrittenResults[0]?.bm25Score !== undefined);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
