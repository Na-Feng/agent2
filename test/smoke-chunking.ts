/**
 * 切分逻辑冒烟：长章节切片唯一、无标题文档兜底、短章节整块、PDF 页码保留、
 * 表格感知（短表整块/长表行切带表头）、HTML 表格转换、页眉页脚清洗。
 * 运行：tsx test/smoke-chunking.ts
 */
import { chunkMarkdown, chunkByFormat } from '../src/search/indexer';
import { htmlToMarkdown, stripPageHeadersFooters } from '../src/parsers/lightweight';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

// 1. 短章节：整块 + 标题路径头
{
  const md = '# 手册\n## 3.1 报销\n报销需在七个工作日内提交。';
  const chunks = chunkMarkdown(md);
  check('短章节单块', chunks.length === 1, `${chunks.length} 块`);
  check('内容含标题路径头', chunks[0].content.startsWith('# 手册 > 3.1 报销'));
  check('sectionPath 完整', JSON.stringify(chunks[0].sectionPath) === JSON.stringify(['手册', '3.1 报销']));
}

// 2. 长章节：切片唯一、每片带头、长度受控
{
  const sentence = (i: number) =>
    `第${i}条：报销人需在出差结束后七个工作日内提交报销申请，附上发票、行程单与审批单据，逾期视为放弃当期报销额度。`;
  const long = '# 第三章 财务制度\n## 3.1 差旅报销\n' + Array.from({ length: 60 }, (_, i) => sentence(i + 1)).join('');
  const chunks = chunkMarkdown(long);
  const contents = new Set(chunks.map((c) => c.content));
  check('长章节多块', chunks.length > 1, `${chunks.length} 块`);
  check('无重复内容块', contents.size === chunks.length, `唯一 ${contents.size}/${chunks.length}`);
  check('每片带标题路径头', chunks.every((c) => c.content.startsWith('# 第三章 财务制度 > 3.1 差旅报销')));
  const maxLen = Math.max(...chunks.map((c) => c.content.length));
  check('单块长度受控（≤1200）', maxLen <= 1200, `max=${maxLen}`);
}

// 3. 无标题文档：长度兜底，不产生单块巨无霸
{
  const noHeading = Array.from(
    { length: 200 },
    (_, i) => `第${i + 1}条注意事项：此段无任何标题结构，用于验证长度兜底切分是否生效。`,
  ).join('');
  const chunks = chunkMarkdown(noHeading);
  const contents = new Set(chunks.map((c) => c.content));
  check('无标题文档多块兜底', chunks.length > 1, `${chunks.length} 块`);
  check('无标题文档无重复块', contents.size === chunks.length, `唯一 ${contents.size}/${chunks.length}`);
  const maxLen = Math.max(...chunks.map((c) => c.content.length));
  check('无标题单块长度受控', maxLen <= 1200, `max=${maxLen}`);
}

// 4. PDF：页码保留、页内标题路径保留
{
  const pdfMd = '## 第 1 页\n\n# 第一章 概述\n\n产品适用于工业环境。\n\n## 第 2 页\n\n# 第二章 安装\n\n安装前请断电。';
  const chunks = chunkByFormat({ markdown: pdfMd, format: 'pdf', pageCount: 2 });
  check('PDF 按页切块', chunks.length === 2, `${chunks.length} 块`);
  check('PDF 页码保留', chunks[0].page === 1 && chunks[1].page === 2);
  check('PDF 页内标题路径保留', chunks[0].content.startsWith('# 第一章 概述'));
}

// 5. 表格：短表整块、不被句子切分打碎
{
  const tbl = '| 项目 | 金额 |\n| --- | --- |\n| 交通费 | 300 |\n| 住宿费 | 400 |';
  const md = '# 手册\n## 费用标准\n' + tbl;
  const chunks = chunkMarkdown(md);
  check('短表格保持整块', chunks.length === 1 && chunks[0].content.includes('住宿费'), `${chunks.length} 块`);
}

// 6. 长表：按行组切分，每片带表头
{
  const rows = Array.from(
    { length: 30 },
    (_, i) => `| 设备型号 X${1000 + i} | 故障率 ${(i % 7) / 100} | 维修周期 ${i + 1} 天 | 备注：适用于第${i + 1}季度生产批次，具体以合同为准 |`,
  );
  const tbl = '| 型号 | 故障率 | 维修周期 | 备注 |\n| --- | --- | --- | --- |\n' + rows.join('\n');
  const md = '# 手册\n## 设备清单\n' + tbl;
  const chunks = chunkMarkdown(md);
  check('长表格多块', chunks.length > 1, `${chunks.length} 块`);
  check('每片带表头', chunks.every((c) => c.content.includes('| 型号 |') && c.content.includes('---')));
  check('行不被打碎（每行以 | 开头或为空）', chunks.every((c) => c.content.split('\n').every((l) => l.trim() === '' || l.startsWith('|') || l.startsWith('#'))));
  const allRows = chunks.reduce((a, c) => a + (c.content.match(/X\d{4}/g)?.length ?? 0), 0);
  check('所有数据行保留', allRows === 30, `${allRows}/30`);
}

// 7. htmlToMarkdown：表格转规范 markdown（含分隔行）
{
  const html = '<table><tr><th>项目</th><th>金额</th></tr><tr><td>交通</td><td>300</td></tr></table>';
  const md = htmlToMarkdown(html);
  check('HTML 表格转 markdown 表头', md.includes('| 项目 | 金额 |'));
  check('HTML 表格含分隔行', /\| --- \| --- \|/.test(md));
  check('HTML 表格数据行保留', md.includes('| 交通 | 300 |'));
}

// 8. 页眉页脚清洗
{
  const pages = [
    '极光科技内部手册\n正文第一页内容。\n第 1 页',
    '极光科技内部手册\n正文第二页内容。\n第 2 页',
    '极光科技内部手册\n正文第三页内容。\n第 3 页',
  ];
  const cleaned = stripPageHeadersFooters(pages);
  check('页眉被清除', cleaned.every((p) => !p.includes('极光科技内部手册')));
  check('页码被清除', cleaned.every((p) => !/第 \d+ 页/.test(p)));
  check('正文保留', cleaned.every((p, i) => p.includes(`正文第${['一', '二', '三'][i]}页内容`)));
  // 少于 3 页不启用
  const short = stripPageHeadersFooters(['极光科技内部手册\n正文。', '极光科技内部手册\n内容。']);
  check('页数 <3 不启用清洗', short[0].includes('极光科技内部手册'));
}

if (failed) {
  console.error(`\n${failed} 个用例失败`);
  process.exit(1);
}
console.log('\n全部通过');
