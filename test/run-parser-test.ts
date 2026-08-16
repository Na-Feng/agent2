/**
 * 文档解析单元测试：验证轻量解析器 + 选择器 + 结构切分。
 *
 * 测试：
 *   1. DOCX 解析（mammoth）→ 结构化 markdown
 *   2. 解析器选择器路由（.txt → 轻量，.pdf → 轻量，其他 → 重/降级）
 *   3. Markdown 结构切分（标题层级 → section 元数据 + 父子结构）
 *
 * 运行：tsx test/run-parser-test.ts
 */

import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ParserResolver } from '../src/parsers/resolver';
import { lightweightParser } from '../src/parsers/lightweight';
import { chunkMarkdown, splitByMarkdownHeadings } from '../src/search/indexer';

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

/** 用 docx 库生成一个带标题/表格的最小 docx（二进制，直接构造） */
async function makeSimpleDocx(): Promise<Buffer> {
  // 最简 docx：一个段落（用 [Content_Types].xml + document.xml）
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
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 产品概述</w:t></w:r></w:p>
    <w:p><w:r><w:t>这是产品概述内容，说明设备的基本功能和规格。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>1.1 技术参数</w:t></w:r></w:p>
    <w:p><w:r><w:t>工作电压 220V，最大功率 5W，工作温度 -10 到 45 度。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第二章 故障排查</w:t></w:r></w:p>
    <w:p><w:r><w:t>故障代码 E1：温度传感器故障，请断电重启。</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  // 手动打包 zip（简化：只写内容文件，docx 需要 zip 结构）
  const { zipSync } = await import('fflate');
  const zipBuffer = zipSync({
    '[Content_Types].xml': Buffer.from(contentTypes),
    '_rels/.rels': Buffer.from(rels),
    'word/document.xml': Buffer.from(document),
  });
  return zipBuffer as Buffer;
}

async function main() {
  // 1. 测试 DOCX 解析
  console.log('\n[测试1] DOCX 解析（mammoth）');
  {
    // 生成一个真实 docx 文件（用 fflate 打包）
    const docx = await makeSimpleDocx();
    const parsed = await lightweightParser.parse(docx, 'test.docx');
    console.log(`  [输出] ${parsed.markdown.slice(0, 200)}`);
    check('解析成功', !!parsed.markdown);
    check('保留标题层级', /第一章|第二章/.test(parsed.markdown));
  }

  // 2. 测试解析器选择器
  console.log('\n[测试2] 解析器选择器路由');
  {
    const resolver = new ParserResolver();
    const txt = await resolver.parse(Buffer.from('# 标题\n内容'), 'note.md');
    check('.md → 轻量', txt.parser === 'lightweight:text');
    const docx = await resolver.parse(await makeSimpleDocx(), 'a.docx');
    check('.docx → 轻量 mammoth', docx.parser === 'lightweight:mammoth');
    // 不支持的格式（无 heavy）→ 抛错
    try {
      await resolver.parse(Buffer.from('x'), 'a.xyz');
      check('未知格式 → 抛错', false);
    } catch {
      check('未知格式 → 抛错', true);
    }
  }

  // 3. 测试 Markdown 结构切分
  console.log('\n[测试3] Markdown 结构切分（标题 → section_path + 父子）');
  {
    const md = `# 第一章 产品概述\n\n这是概述内容。\n\n## 1.1 技术参数\n\n工作电压 220V。\n\n# 第二章 故障排查\n\n故障代码 E1。\n`;
    const sections = splitByMarkdownHeadings(md);
    check('切出 3 个 section（含无标题段）', sections.length === 3, `n=${sections.length}`);
    check('section[1] 标题是"1.1 技术参数"', sections[1]?.heading === '1.1 技术参数', `s=${sections[1]?.heading}`);
    check('section[2] 标题是"第二章 故障排查"', sections[2]?.heading === '第二章 故障排查');
    // section_path：嵌套标题保留完整路径
    check('section[1] 路径含父标题', sections[1]?.sectionPath?.includes('第一章 产品概述') ?? false, `path=${JSON.stringify(sections[1]?.sectionPath)}`);
    check('section[1] 路径含自身标题', sections[1]?.sectionPath?.includes('1.1 技术参数') ?? false);
    check('section[1] 路径长度 2', sections[1]?.sectionPath?.length === 2, `len=${sections[1]?.sectionPath?.length}`);
    check('section[2] 路径只含自身', sections[2]?.sectionPath?.length === 1, `path=${JSON.stringify(sections[2]?.sectionPath)}`);

    const chunks = chunkMarkdown(md);
    check('chunk 内容含标题路径头', chunks.every((c) => c.sectionPath === null || c.content.startsWith('# ')));
    console.log(`  [chunks] ${chunks.length} 个`);
    chunks.forEach((c, i) => console.log(`    #${i} section="${c.section}" path=${JSON.stringify(c.sectionPath)} len=${c.content.length}`));
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
