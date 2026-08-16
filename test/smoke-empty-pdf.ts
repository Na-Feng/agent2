/**
 * 空文本 PDF 拦截冒烟：无文字层的 PDF 应报错而不是静默入库。
 * 运行：tsx test/smoke-empty-pdf.ts
 */
import { lightweightParser } from '../src/parsers/lightweight';

// 最小单页空白 PDF（无内容流文字）
const blankPdf = Buffer.from(
  `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<<>>>>endobj
trailer<</Root 1 0 R/Size 4>>`, 'utf-8');

async function main() {
  try {
    await lightweightParser.parse(blankPdf, 'blank.pdf');
    console.error('✗ 空文本 PDF 未被拦截（应抛错）');
    process.exit(1);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`✓ 已拦截: ${msg}`);
    if (!msg.includes('无文本层')) { console.error('✗ 错误信息不明确'); process.exit(1); }
  }
  console.log('全部通过');
}
main();
