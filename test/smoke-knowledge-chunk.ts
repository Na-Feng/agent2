/**
 * KnowledgeChunk 核心升级测试集：
 *   1. 结构化、类型化切分（Paragraph / FAQ / Table / List / Code / Rule）
 *   2. rawContent 与 retrievalText 严格分离（原文纯净性）
 *   3. Document Tree 与 Parent / Section / Sibling 关系链
 *   4. Chunk 质量检查器（Quality Checker）
 *   5. Parent / Section Expansion 检索后处理
 *   6. SQLite 存储与字段存取完整性
 *
 * 运行：npx tsx test/smoke-knowledge-chunk.ts
 */

import { buildKnowledgeChunks, checkChunkQuality, type KnowledgeChunk } from '../src/search/chunker';
import { SQLiteStore } from '../src/search/sqlite-store';
import { postProcess } from '../src/search/postprocess';
import type { SearchResult } from '../src/search/search';
import path from 'node:path';
import fs from 'node:fs';

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function testSpecializedChunking() {
  console.log('\n[测试 1] 专用知识单元类型识别与切分');

  const md = `
# 综合政策手册

## 1. 常见问题
**问：** 如何申请调休？
**答：** 需提前在钉钉提交调休申请，由部门总监审批后生效。

## 2. 差旅标准表
| 职级 | 住宿标准 | 交通标准 | 餐补 |
| --- | --- | --- | --- |
| P5-P6 | 350元/天 | 二等座/经济舱 | 80元/天 |
| P7-P8 | 500元/天 | 一等座/经济舱 | 100元/天 |
| M1以上 | 800元/天 | 商务座/公务舱 | 150元/天 |

## 3. 报销必备清单
- 增值税电子普通发票或专用发票
- 机票行程单或火车票票根
- 出差审批单打印件
- 招待费用明细清单

## 4. 核心考核条款
第十五条 绩效考核评定：季度绩效分为 S、A、B、C、D 五级。连续两个季度绩效为 D 者，公司将启动绩效改进计划(PIP)，改进期为 30 天。

## 5. 工具配置脚本
\`\`\`bash
export AGENT_ENV=production
npm run start
\`\`\`
`;

  const { chunks, report } = buildKnowledgeChunks({ markdown: md });

  // 1. FAQ 检查
  const faqChunk = chunks.find((c) => c.type === 'faq');
  check('正确识别 FAQ 类型', !!faqChunk, `types=${chunks.map((c) => c.type).join(',')}`);
  check('FAQ 元数据包含 question 和 answer', Boolean(faqChunk?.metadata.question?.toString().includes('调休') && faqChunk?.metadata.answer?.toString().includes('钉钉')));
  check('FAQ rawContent 保持纯净', Boolean(!faqChunk?.rawContent.startsWith('# ')));

  // 2. Table 检查
  const tableChunk = chunks.find((c) => c.type === 'table');
  check('正确识别 Table 类型', !!tableChunk);
  check('Table 元数据提取表头', Boolean(Array.isArray(tableChunk?.metadata.headers) && tableChunk?.metadata.headers.includes('住宿标准')));
  check('Table rawContent 是标准 markdown 表格', Boolean(tableChunk?.rawContent.includes('| 职级 | 住宿标准 |')));

  // 3. List 检查
  const listChunk = chunks.find((c) => c.type === 'list');
  check('正确识别 List 类型', !!listChunk);
  check('List 元数据包含 itemCount', Boolean(Number(listChunk?.metadata.itemCount) >= 4));

  // 4. Rule 检查
  const ruleChunk = chunks.find((c) => c.type === 'rule');
  check('正确识别 Rule 规则条款类型', !!ruleChunk);
  check('Rule 条款元数据提取标题', Boolean(ruleChunk?.metadata.ruleTitle?.toString().includes('第十五条')));

  // 5. Code 检查
  const codeChunk = chunks.find((c) => c.type === 'code');
  check('正确识别 Code 类型', !!codeChunk);
  check('Code 语言识别', Boolean(codeChunk?.metadata.language === 'bash'));

  // 6. 关系链检查
  check('所有 Chunk 具有 sectionPath', chunks.every((c) => c.sectionPath.length > 0));
  check('相邻 Chunk prevId/nextId 链条完整', chunks[1].prevId === chunks[0].id && chunks[0].nextId === chunks[1].id);
}

async function testQualityChecker() {
  console.log('\n[测试 2] Chunk 质量检查器 (Quality Checker)');

  const invalidChunks: KnowledgeChunk[] = [
    {
      id: 'chunk_1',
      documentId: 'doc_1',
      sectionId: 'sec_1',
      parentId: null,
      chunkIndex: 0,
      type: 'paragraph',
      rawContent: '这是正常的一个段落内容。',
      retrievalText: '这是正常的一个段落内容。',
      sectionPath: ['第一章'],
      prevId: null,
      nextId: 'chunk_2',
      tokenCount: 20,
      page: null,
      metadata: {},
    },
    {
      id: 'chunk_2',
      documentId: 'doc_1',
      sectionId: 'sec_1',
      parentId: null,
      chunkIndex: 1,
      type: 'paragraph',
      rawContent: '这是一个悬空结尾句子，未说完，',
      retrievalText: '这是一个悬空结尾句子，未说完，',
      sectionPath: ['第一章'],
      prevId: 'chunk_1',
      nextId: 'chunk_3',
      tokenCount: 15,
      page: null,
      metadata: {},
    },
    {
      id: 'chunk_3',
      documentId: 'doc_1',
      sectionId: 'sec_1',
      parentId: null,
      chunkIndex: 2,
      type: 'paragraph',
      rawContent: '短',
      retrievalText: '短',
      sectionPath: ['第一章'],
      prevId: 'chunk_2',
      nextId: 'chunk_4',
      tokenCount: 1,
      page: null,
      metadata: {},
    },
    {
      id: 'chunk_4',
      documentId: 'doc_1',
      sectionId: 'sec_1',
      parentId: null,
      chunkIndex: 3,
      type: 'paragraph',
      rawContent: '这是正常的一个段落内容。', // 与 chunk_1 重复
      retrievalText: '这是正常的一个段落内容。',
      sectionPath: ['第一章'],
      prevId: 'chunk_3',
      nextId: null,
      tokenCount: 20,
      page: null,
      metadata: {},
    },
  ];

  const report = checkChunkQuality(invalidChunks);
  check('检测出悬空标点 (truncated_sentence)', report.issues.some((i) => i.type === 'truncated_sentence'));
  check('检测出过短碎片 (abnormal_tokens)', report.issues.some((i) => i.type === 'abnormal_tokens'));
  check('检测出重复块 (duplicate)', report.issues.some((i) => i.type === 'duplicate'));
}

async function testParentSectionExpansion() {
  console.log('\n[测试 3] Parent / Section Expansion 检索后处理');

  const candidates: SearchResult[] = [
    {
      chunkId: 'c1',
      docId: 'doc_1',
      title: '财务手册',
      knowledgeBase: 'default',
      section: '差旅报销',
      sectionPath: ['财务管理', '差旅报销'],
      chunkIndex: 1,
      page: 1,
      content: '# 财务管理 > 差旅报销\n\n差旅第一部分：报销流程与原则。',
      rawContent: '差旅第一部分：报销流程与原则。',
      parentId: 'unit_parent_1',
      sectionId: 'sec_1',
      score: 0.9,
    },
    {
      chunkId: 'c2',
      docId: 'doc_1',
      title: '财务手册',
      knowledgeBase: 'default',
      section: '差旅报销',
      sectionPath: ['财务管理', '差旅报销'],
      chunkIndex: 2,
      page: 1,
      content: '# 财务管理 > 差旅报销\n\n差旅第二部分：发票合规与核销要求。',
      rawContent: '差旅第二部分：发票合规与核销要求。',
      parentId: 'unit_parent_1', // 相同 parentId
      sectionId: 'sec_1',
      score: 0.85,
    },
  ];

  const { results, stats } = postProcess(candidates, { minScore: 0.1, maxMergeLength: 2000 });
  check('同 Parent 语义单元合并成功', results.length === 1 && stats.merged === 1);
  check('合并后 rawContent 包含两段完整原文', Boolean(results[0].rawContent?.includes('第一部分') && results[0].rawContent?.includes('第二部分')));
  check('合并后保留最高得分 0.9', results[0].score === 0.9);
}

async function testStoreIntegration() {
  console.log('\n[测试 4] SQLiteStore 存储层新字段读写');

  const testDb = path.join(process.cwd(), 'data', 'test_kc_store.sqlite');
  if (fs.existsSync(testDb)) fs.rmSync(testDb);

  const store = new SQLiteStore(testDb);

  try {
    const md = '# 系统指南\n## 登录方式\n用户使用 SSO 登录。';
    const { chunks } = buildKnowledgeChunks({ markdown: md });

    const embedding = new Float32Array(4096).fill(0.1);
    store.insertDocument(
      {
        id: 'doc_test',
        title: '系统指南',
        knowledgeBase: 'default',
        source: 'manual.md',
        totalChunks: chunks.length,
        createdAt: new Date().toISOString(),
        contentHash: 'hash_123',
        version: 1,
      },
      chunks.map((c, i) => ({
        id: c.id,
        docId: 'doc_test',
        title: '系统指南',
        knowledgeBase: 'default',
        section: c.sectionPath[0] ?? null,
        sectionPath: c.sectionPath,
        page: c.page,
        chunkIndex: i,
        content: c.retrievalText,
        rawContent: c.rawContent,
        retrievalText: c.retrievalText,
        chunkType: c.type,
        parentId: c.parentId,
        sectionId: c.sectionId,
        prevId: c.prevId,
        nextId: c.nextId,
        tokenCount: c.tokenCount,
        metadata: c.metadata,
        embedding,
      })),
    );

    const savedChunks = store.getChunksByDoc('doc_test');
    check('从 DB 正确读出 chunks 记录', savedChunks.length === chunks.length);
    check('rawContent 正确保存与读出', savedChunks[0].rawContent === chunks[0].rawContent);
    check('chunkType 正确保存与读出', savedChunks[0].chunkType === chunks[0].type);
    check('sectionId / parentId 正确保存与读出', !!savedChunks[0].sectionId && !!savedChunks[0].parentId);

    const singleChunk = store.getChunkById(chunks[0].id);
    check('getChunkById 单条获取成功', singleChunk?.id === chunks[0].id);

    const ftsResults = store.searchFts('SSO 登录', 5);
    check('FTS BM25 检索命中', ftsResults.length > 0 && ftsResults[0].chunkId === chunks[0].id);
  } finally {
    store.close();
    if (fs.existsSync(testDb)) fs.rmSync(testDb);
  }
}

async function main() {
  await testSpecializedChunking();
  await testQualityChecker();
  await testParentSectionExpansion();
  await testStoreIntegration();

  console.log(`\n[KnowledgeChunk 测试总结] 通过 ${passed} / 失败 ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[测试异常]', err);
  process.exit(1);
});
