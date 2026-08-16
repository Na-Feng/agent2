/**
 * 测试上传 API：造一个 docx 上传，验证"上传 → 解析 → 索引"。
 *
 * 运行：tsx test/upload-test.ts（需 dev server 在 3000 跑）
 */

import { zipSync } from 'fflate';

async function makeDocx(): Promise<Buffer> {
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 远程办公制度</w:t></w:r></w:p>
    <w:p><w:r><w:t>远程办公需提前一天在 OA 系统提交申请，每周最多 3 天。</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第二章 设备领用</w:t></w:r></w:p>
    <w:p><w:r><w:t>新员工入职可领用笔记本电脑一台，型号 ThinkPad X1，需签收登记。</w:t></w:r></w:p>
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
  const docx = await makeDocx();
  const form = new FormData();
  form.append('file', new Blob([docx as unknown as BlobPart], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), '远程办公制度.docx');
  form.append('knowledgeBase', '员工制度');

  console.log('[upload] 上传测试 docx...');
  const resp = await fetch('http://localhost:3000/api/docs', { method: 'POST', body: form });
  const data = (await resp.json()) as { ok?: boolean; docId?: string; chunkCount?: number; parser?: string; format?: string; error?: string };
  console.log('[upload] 响应:', JSON.stringify(data, null, 2));
  if (!data.ok) {
    console.error('[upload] 失败:', data.error);
    process.exit(1);
  }
  console.log('[upload] ✅ 成功');
}

main().catch((err) => {
  console.error('[upload] 异常:', err);
  process.exit(1);
});
