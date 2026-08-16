/**
 * 真实网络语料入库：解析 → 切分 → embedding → 临时库，并输出统计与事实锚点（供检索评测用）。
 * 语料：test/corpus/（信通院 PDF、人民日报版面 PDF、kubeadm md、ES6 md、三国 txt）
 * 运行：tsx test/integration-corpus.ts
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DocumentPipeline } from '../src/pipeline';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { Indexer } from '../src/search/indexer';

const TMP_DB = path.join(os.tmpdir(), `corpus-kb-${Date.now()}.db`);
fs.writeFileSync(path.join(process.cwd(), 'test', 'corpus', '_dbpath.txt'), TMP_DB);

async function main() {
  const store = new SQLiteStore(TMP_DB);
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY! });
  const indexer = new Indexer(store, embedder);
  const pl = new DocumentPipeline({});

  const corpus: { file: string; title: string; kb: string; trim?: number }[] = [
    { file: 'caict-cloud-2025.pdf', title: '云计算蓝皮书 2025', kb: '行业报告' },
    { file: 'rmrb-page.pdf', title: '人民日报 能源转型白皮书版面', kb: '行业报告' },
    { file: 'kubeadm.md', title: 'kubeadm 创建集群指南', kb: '技术文档' },
    { file: 'es6-destructuring.md', title: 'ES6 变量的解构赋值', kb: '技术文档' },
    { file: 'sanguo.txt', title: '三国演义（节选）', kb: '文学文本', trim: 100_000 },
  ];

  for (const c of corpus) {
    const buf = fs.readFileSync(path.join('test', 'corpus', c.file));
    const t0 = Date.now();
    try {
      const { parsed } = await pl.parseAndChunk(buf, c.file);
      let markdown = parsed.markdown;
      if (c.trim) markdown = markdown.slice(0, c.trim); // 大文本节选
      const res = await indexer.indexDocument({ title: c.title, knowledgeBase: c.kb, source: c.file, content: markdown, format: parsed.format, pageCount: parsed.pageCount });
      const chunks = store.getChunksByDoc(res.docId);
      const lens = chunks.map((x) => x.content.length).sort((a, b) => a - b);
      console.log(`\n[${c.title}] parser=${parsed.parser} pages=${parsed.pageCount ?? '-'} → ${res.chunkCount} 块 v${res.version} ${Date.now() - t0}ms`);
      console.log(`  长度: min=${lens[0]} p25=${lens[Math.floor(lens.length / 4)]} 中位=${lens[Math.floor(lens.length / 2)]} max=${lens[lens.length - 1]} 平均块长=${res.avgChunkLength}`);
      if (res.warnings.length) console.log(`  告警: ${res.warnings.join('; ')}`);
    } catch (err) {
      console.log(`\n[${c.title}] 入库失败（${Date.now() - t0}ms）: ${(err as Error).message.slice(0, 160)}`);
    }
  }
  store.close();
  console.log('\n入库完成 →', TMP_DB);
}
main().catch((e) => { console.error(e); process.exit(1); });
