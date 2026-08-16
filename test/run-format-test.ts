/**
 * 格式感知切分测试：验证 Word/PDF/纯文本按来源格式正确切分。
 *
 * 关键验证点：
 *   1. Word → markdown → 标题切分（章节作为 section）
 *   2. PDF → 按页切（页码作为 page，不造假章节）
 *   3. 纯文本 → markdown 切分（无标题，section=null）
 *   4. parseAndChunk 流水线一步到位
 *
 * 运行：tsx test/run-format-test.ts
 */

import { chunkByFormat, chunkMarkdown, splitByMarkdownHeadings, splitIntoChunks } from '../src/search/indexer';
import { createPipeline } from '../src/pipeline';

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

/** 生成真实 DOCX（含标题层级） */
async function makeDocx(): Promise<Buffer> {
  const { zipSync } = await import('fflate');
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 产品概述</w:t></w:r></w:p>
    <w:p><w:r><w:t>这是产品概述内容，说明设备的基本功能。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>1.1 技术参数</w:t></w:r></w:p>
    <w:p><w:r><w:t>工作电压 220V，最大功率 5W。</w:t></w:r></w:p>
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

/** 模拟 PDF 解析输出（lightweight pdfjs 格式） */
function makePdfMarkdown(): string {
  return `## 第 1 页

# 第一章 产品概述

这是产品概述内容。

## 第 2 页

# 第二章 故障排查

故障代码 E1：温度传感器故障。
`;
}

async function main() {
  // ---- 1. Word → markdown → 标题切分 ----
  console.log('\n[用例1] Word DOCX → markdown 切分（章节保留）');
  {
    const docx = await makeDocx();
    const pipeline = createPipeline();
    const { parsed, chunks } = await pipeline.parseAndChunk(docx, '产品手册.docx');
    console.log(`  [解析器] ${parsed.parser}  format=${parsed.format}`);
    console.log(`  [markdown] ${parsed.markdown.slice(0, 100)}`);
    check('Word 解析 format=markdown', parsed.format === 'markdown');
    const sections = [...new Set(chunks.map((c) => c.section).filter(Boolean))];
    console.log(`  [sections] ${sections.join(', ')}`);
    check('保留章节标题', sections.includes('第一章 产品概述'), `sections=${sections.join(', ')}`);
    check('保留子标题', sections.includes('1.1 技术参数'));
    check('chunk 内容含标题路径头', chunks.every((c) => c.sectionPath === null || c.content.startsWith('# ')));
  }

  // ---- 2. PDF → 按页切（页码引用，非假章节） ----
  console.log('\n[用例2] PDF markdown → 按页切（页码引用）');
  {
    const chunks = chunkByFormat({ markdown: makePdfMarkdown(), format: 'pdf', pageCount: 2 });
    console.log(`  [chunks] ${chunks.length} 个`);
    chunks.forEach((c, i) => console.log(`    #${i} section="${c.section}" page=${c.page} — ${c.content.slice(0, 30)}`));
    // 页内真实标题保留为 section，页码为 page
    const page1 = chunks.find((c) => c.page === 1);
    const page2 = chunks.find((c) => c.page === 2);
    check('chunk 带页码', chunks.every((c) => c.page !== null), `pages=${chunks.map((c) => c.page)}`);
    check('页内真实标题保留', page1?.section === '第一章 产品概述', `s=${page1?.section}`);
    check('第二页标题保留', page2?.section === '第二章 故障排查', `s=${page2?.section}`);
    // 关键：不把"第 1 页"当 section
    const fakeSection = chunks.some((c) => c.section?.includes('第 1 页'));
    check('不把页码当 section', !fakeSection);
  }

  // ---- 3. 纯文本 → markdown 切分（无标题） ----
  console.log('\n[用例3] 纯文本 → markdown 切分');
  {
    const chunks = chunkByFormat({ markdown: '这是一段很长的纯文本。' + '这里继续。'.repeat(100), format: 'text', pageCount: null });
    check('切分成功', chunks.length >= 1, `n=${chunks.length}`);
    check('section=null', chunks.every((c) => c.section === null));
  }

  // ---- 4. 基础切分函数 ----
  console.log('\n[用例4] 基础切分函数');
  {
    const md = `# 标题A\n\n内容A。\n\n# 标题B\n\n内容B。`;
    const sections = splitByMarkdownHeadings(md);
    check('按标题切 2 段', sections.length === 2, `n=${sections.length}`);
    const chunks = splitIntoChunks('这是一个超长的段落，'.repeat(60), 100);
    check('长文本切成多块', chunks.length > 1, `n=${chunks.length}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
