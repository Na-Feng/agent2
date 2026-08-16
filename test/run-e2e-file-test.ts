/**
 * 端到端测试：真实 DOCX 文件 → 解析 → 切分 → embedding → 入库 → agent 问答。
 *
 * 前置：data/kb.db 已存在（跑过 init.ts 有样例数据）
 * 流程：
 *   1. 生成一个真实 DOCX（含标题层级/表格内容）
 *   2. ParserResolver 解析 → 结构化 markdown
 *   3. Indexer 切分（Markdown 结构）→ 批量 embedding → 入库
 *   4. agent + search_knowledge 问答验证新文档可被检索到
 *
 * 运行：tsx test/run-e2e-file-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { ParserResolver } from '../src/parsers/resolver';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { Indexer } from '../src/search/indexer';
import { HybridSearch } from '../src/search/search';

const BASE = process.env.LLM_BASE_URL ?? '';
const KEY = process.env.LLM_API_KEY ?? '';
const MODEL = process.env.LLM_MODEL ?? '';
const MODELSCOPE_KEY = process.env.MODELSCOPE_API_KEY ?? '';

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

/** 生成真实 DOCX（含标题层级 + 表格，模拟企业培训文档） */
async function makeTrainingDocx(): Promise<Buffer> {
  const { zipSync } = await import('fflate');
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 新员工入职流程</w:t></w:r></w:p>
    <w:p><w:r><w:t>新员工入职第一周需要完成以下事项：签署劳动合同、领取工牌和电脑、参加部门介绍会、完成信息安全培训。</w:t></w:r></w:p>
    <w:p><w:r><w:t>信息安全培训要求在入职 3 天内完成，否则无法开通系统权限。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>1.1 需提交材料</w:t></w:r></w:p>
    <w:p><w:r><w:t>身份证复印件、学历证书复印件、银行卡信息、一寸照片两张。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第二章 转正考核标准</w:t></w:r></w:p>
    <w:p><w:r><w:t>试用期为 6 个月，转正需通过部门主管面谈和 360 度评估。</w:t></w:r></w:p>
    <w:p><w:r><w:t>绩效考核得分达到 70 分以上方可转正，低于 70 分延长试用期 1 个月。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第三章 信息安全规定</w:t></w:r></w:p>
    <w:p><w:r><w:t>员工不得将公司内部资料外传，包括但不限于客户信息、财务数据、源代码。</w:t></w:r></w:p>
    <w:p><w:r><w:t>密码每 90 天需更换一次，禁止使用简单密码如 123456 或生日。</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  return zipSync({
    '[Content_Types].xml': Buffer.from(contentTypes),
    '_rels/.rels': Buffer.from(rels),
    'word/document.xml': Buffer.from(document),
  }) as Buffer;
}

async function main() {
  if (!BASE || !KEY || !MODEL || !MODELSCOPE_KEY) {
    console.error('缺少环境变量（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL / MODELSCOPE_API_KEY）');
    process.exit(1);
  }

  // ---- 1. 生成 + 解析 DOCX ----
  console.log('\n[步骤1] 生成 + 解析真实 DOCX');
  const docx = await makeTrainingDocx();
  const resolver = new ParserResolver();
  const parsed = await resolver.parse(docx, '员工培训手册.docx');
  console.log(`  [解析器] ${parsed.parser}`);
  console.log(`  [markdown 前 150 字] ${parsed.markdown.slice(0, 150)}`);
  check('解析成功', parsed.markdown.length > 0);

  // ---- 2. 索引入库 ----
  console.log('\n[步骤2] 切分 + embedding + 入库');
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({ apiKey: MODELSCOPE_KEY });
  const indexer = new Indexer(store, embedder);
  const before = store.countChunks();
  const { docId, chunkCount } = await indexer.indexDocument({
    title: '员工培训手册',
    knowledgeBase: '员工制度',
    source: '员工培训手册.docx',
    content: parsed.markdown,
  });
  const after = store.countChunks();
  console.log(`  [docId] ${docId} 新增 ${chunkCount} chunks（${before} → ${after}）`);
  check('入库成功', after > before);

  // ---- 3. 检索验证 ----
  console.log('\n[步骤3] 检索新文档');
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]));
  const results = await search.search({ query: '信息安全培训多久完成', topK: 3 });
  const hit = results.find((r) => r.docId === docId);
  console.log(`  [检索] "${'信息安全培训多久完成'}"`);
  results.forEach((r, i) => console.log(`    #${i + 1} [${r.score.toFixed(3)}] ${r.title} — ${r.section ?? ''} — ${r.content.slice(0, 40)}`));
  check('检索命中新文档', !!hit, `top=${results.map((r) => r.title).join(', ')}`);
  check('命中带章节', !!hit?.section, `section=${hit?.section}`);

  // ---- 4. agent 问答 ----
  console.log('\n[步骤4] agent 问答（引用新文档）');
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const agent = createAgent({
    provider,
    model: MODEL,
    tools: registry,
    systemPrompt: '你是企业知识库助手。回答必须基于检索到的资料，注明来源（文档标题+章节）。涉及知识库时先调用 search_knowledge。',
  });
  const r = await agent.run('新员工的信息安全培训要求多久内完成？转正考核需要多少分？');
  for (const ex of r.executions) {
    const args = JSON.parse(ex.call.arguments);
    console.log(`  [tool] search_knowledge("${args.query}")`);
  }
  console.log(`  [回答] ${r.finalMessage.content}`);
  check('回答含 3 天', r.finalMessage.content?.includes('3 天') ?? r.finalMessage.content?.includes('3天') ?? false, `content=${r.finalMessage.content}`);
  check('回答含 70 分', r.finalMessage.content?.includes('70') ?? false, `content=${r.finalMessage.content}`);
  check('注明来源', /员工培训手册/.test(r.finalMessage.content ?? ''));

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
