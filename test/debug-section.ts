/**
 * section_path + 父子结构检索诊断。
 *
 * 验证：
 *   1. section_path 是否正确存储
 *   2. section 过滤是否生效
 *   3. 父子结构（父块内容）是否影响检索质量
 */

import 'dotenv/config';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { HybridSearch } from '../src/search/search';

async function main() {
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });

  // 1. 查看存储的 section_path
  console.log('\n[1] chunks 的 section_path 分布:');
  const all = store.getAllChunks();
  const pathCount = new Map<string, number>();
  for (const c of all) {
    const key = c.sectionPath?.join(' > ') ?? '(无章节)';
    pathCount.set(key, (pathCount.get(key) ?? 0) + 1);
  }
  for (const [k, v] of pathCount) console.log(`  ${v}x  ${k}`);

  // 2. section 过滤验证
  console.log('\n[2] section 过滤 "第二章 报销制度":');
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]));
  const filtered = await search.search({ query: '报销', section: '第二章 报销制度', topK: 3 });
  filtered.forEach((r, i) => {
    console.log(`  #${i + 1} [${r.score.toFixed(3)}] ${r.title} — ${r.sectionPath?.join(' > ') ?? '无'} — ${r.content.slice(0, 40)}`);
  });
  console.log('  (应只命中员工手册的报销章节)');

  // 3. 对比：无 section 过滤检索"报销"
  console.log('\n[3] 无过滤检索"报销":');
  const unfiltered = await search.search({ query: '报销', topK: 3 });
  unfiltered.forEach((r, i) => {
    console.log(`  #${i + 1} [${r.score.toFixed(3)}] ${r.title} — ${r.sectionPath?.join(' > ') ?? '无'} — ${r.content.slice(0, 40)}`);
  });

  // 4. 父子结构影响：同一 query 用子块 vs 父块内容对比
  console.log('\n[4] 检索质量对比（父块 vs 子块内容）:');
  const query = 'X200 故障代码 E1 怎么处理';
  const qvec = await embedder.embed([query]).then((v) => v[0]);
  // 手动算每个 chunk 子块内容（用 chunk 自身，非父块）的余弦
  const scored = all
    .map((c) => ({ c, s: cosine(qvec, c.embedding) }))
    .sort((a, b) => b.s - a.s);
  scored.slice(0, 5).forEach((x, i) => {
    console.log(`  #${i + 1} [${x.s.toFixed(4)}] ${x.c.title} — ${x.c.sectionPath?.join(' > ') ?? '无'} — ${x.c.content.slice(0, 40)}`);
  });

  store.close();
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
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
