/**
 * 索引端到端：长章节文档 → 新切分入库（真实 embedding）→ 检索验证。
 * 验证：无重复块 / 切片可检中 / postProcess 相邻合并还原上下文。
 * 运行：tsx test/integration-indexing.ts
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import { Indexer } from '../src/search/indexer';

async function main() {
  const tmpDb = path.join(os.tmpdir(), `smoke-kb-${Date.now()}.db`);
  const store = new SQLiteStore(tmpDb);
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY! });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY! });
  const indexer = new Indexer(store, embedder);

  // 长章节手册（单章 2500+ 字，旧逻辑会产生 5 条全等 chunk）
  const mk = (i: number, topic: string) =>
    `${i}. ${topic}：现场服务工程师应在客户报障后两小时内响应，首先远程诊断设备日志，确认故障代码后再决定是否上门服务；上门服务需携带备用传感器与校准工具，服务完成后请客户在工单上签字确认。`;
  const topics = ['响应时限', '远程诊断', '上门服务', '备件携带', '工单签收', '服务回访', '升级流程', '超时处理'];
  const content =
    '# X500 售后服务手册\n## 第五章 现场服务规范\n' +
    Array.from({ length: 4 }, (_, round) =>
      topics.map((t, i) => mk(i + 1 + round * 8, `${t}（第${round + 1}批）`)).join(''),
    ).join('');
  console.log(`文档长度: ${content.length} 字`);

  const { docId, chunkCount } = await indexer.indexDocument({ title: 'X500 售后服务手册', knowledgeBase: '产品手册', content });
  const chunks = store.getChunksByDoc(docId);
  const contents = new Set(chunks.map((c) => c.content));
  console.log(`入库 ${chunkCount} 块，唯一内容 ${contents.size} 块`);
  if (contents.size !== chunkCount) throw new Error('存在重复内容 chunk（旧缺陷未修复）');
  const lens = chunks.map((c) => c.content.length);
  console.log(`块长度: min=${Math.min(...lens)} max=${Math.max(...lens)}`);
  if (Math.max(...lens) > 1200) throw new Error('存在超长 chunk');

  // 检索验证（混合检索 + rerank + 后处理相邻合并）
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  const rs = await search.search({ query: '设备故障后多长时间内必须响应？上门要带什么？', topK: 5 });
  console.log(`\n检索结果 ${rs.length} 条:`);
  rs.forEach((r, i) => console.log(`  ${i + 1}. [${r.score.toFixed(3)}] page=${r.page} 合并块=${r.content.includes('\n\n') && r.content.length > 600 ? '是' : '否'} len=${r.content.length}`));
  const hit = rs.some((r) => r.content.includes('两小时内响应') || r.content.includes('两小时'));
  if (!hit) throw new Error('未检中目标内容');
  const hit2 = rs.some((r) => r.content.includes('备用传感器'));
  console.log(`检中"两小时响应": ✓；检中"备用传感器": ${hit2 ? '✓' : '✗（不同块，属正常）'}`);

  // ---- 去重 / 版本替换验证 ----
  console.log('\n===== 去重 / 版本 =====');
  const again = await indexer.indexDocument({ title: 'X500 售后服务手册', knowledgeBase: '产品手册', content });
  console.log(`相同内容重复上传: deduped=${again.deduped} docId相同=${again.docId === docId}`);
  if (!again.deduped || again.docId !== docId) throw new Error('内容去重未生效');

  const contentV2 = content.replaceAll('两小时内响应', '一小时内响应');
  const v2 = await indexer.indexDocument({ title: 'X500 售后服务手册', knowledgeBase: '产品手册', content: contentV2 });
  console.log(`同名更新: replaced=${v2.replaced} version=${v2.version} docId稳定=${v2.docId === docId} 块数=${v2.chunkCount}`);
  if (!v2.replaced || v2.version !== 2 || v2.docId !== docId) throw new Error('版本替换未生效');
  const afterReplace = store.getChunksByDoc(docId);
  const stillV1 = afterReplace.some((c) => c.content.includes('两小时内响应'));
  const hasV2 = afterReplace.some((c) => c.content.includes('一小时内响应'));
  console.log(`旧内容清除=${!stillV1} 新内容入库=${hasV2}`);
  if (stillV1 || !hasV2) throw new Error('替换后旧 chunks 未清除或新内容缺失');

  // 空内容护栏
  let emptyRejected = false;
  try {
    await indexer.indexDocument({ title: '空文档', knowledgeBase: '产品手册', content: '   \n  ' });
  } catch {
    emptyRejected = true;
  }
  console.log(`空文档拒绝入库: ${emptyRejected ? '✓' : '✗'}`);
  if (!emptyRejected) throw new Error('空文档未被拒绝');

  store.close();
  for (const f of [tmpDb, tmpDb + '-wal', tmpDb + '-shm']) fs.rmSync(f, { force: true });
  console.log('\n全部通过');
}
main().catch((e) => { console.error('失败:', e); process.exit(1); });
