/**
 * 轻量解析器：pdfjs-dist(PDF) + mammoth(DOCX)。
 *
 * 免费、快、无外部依赖。适合"有文本层"的干净 PDF 和 Word 文档。
 * 局限：扫描件（图片 PDF）读不到文字；复杂表格/图表还原有限。
 * 复杂文档由 resolver 路由到重解析器（LlamaParse）。
 */

import path from 'node:path';
import type { DocumentParser, ParsedDocument } from './parser';

export const LIGHTWEIGHT_EXTENSIONS = ['.pdf', '.docx', '.md', '.txt'];
// 注：.doc（老版二进制格式）mammoth 实际不支持，解析会失败——不放进来，
// 让 resolver 路由到重解析器，未配置时给出明确的"不支持"错误而不是垃圾数据。

class LightweightParser implements DocumentParser {
  readonly kind = 'lightweight' as const;

  supportedExtensions(): string[] {
    return LIGHTWEIGHT_EXTENSIONS;
  }

  async parse(buffer: Buffer, fileName: string): Promise<ParsedDocument> {
    const ext = path.extname(fileName).toLowerCase();
    switch (ext) {
      case '.pdf':
        return this.parsePdf(buffer);
      case '.docx':
        return this.parseDocx(buffer);
      case '.md':
      case '.txt':
        return {
          markdown: buffer.toString('utf-8'),
          format: ext === '.md' ? 'markdown' : 'text',
          parser: 'lightweight:text',
          pageCount: null,
        };
      default:
        throw new Error(`轻量解析器不支持: ${fileName}`);
    }
  }

  /** PDF：pdfjs-dist 提取文本（带页分隔 + 页眉页脚清洗） */
  private async parsePdf(buffer: Buffer): Promise<ParsedDocument> {
    // pdfjs-dist 动态导入（Node 环境下需 legacy build）
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer) });
    const doc = await loadingTask.promise;

    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      // 按行合并文本（保留大致排版）
      let text = '';
      let lastY: number | null = null;
      for (const item of content.items as { str?: string; transform?: number[] }[]) {
        if (!item.str) continue;
        const y = item.transform?.[5] ?? 0;
        if (lastY !== null && Math.abs(y - lastY) > 5) {
          text += '\n';
        }
        text += item.str;
        lastY = y;
      }
      pages.push(text.trim());
    }

    await loadingTask.destroy().catch(() => {});

    // 无文本层检测：扫描件/图片 PDF 提不出文字，静默入库会产生一堆永远检索不到的空 chunk。
    // 平均每页 < 5 个字符视为无文本层，直接报错（配置了重解析器时 resolver 会自动降级重解析）。
    const totalChars = pages.reduce((a, p) => a + p.length, 0);
    if (totalChars < doc.numPages * 5) {
      throw new Error(
        `PDF 无文本层（疑似扫描件，共 ${doc.numPages} 页仅提取 ${totalChars} 字符）。` +
          '请配置 LLAMAPARSE_API_KEY 启用重解析，或上传文字版 PDF。',
      );
    }

    // 页眉页脚清洗：跨页重复的页首/页尾行（公司名/文档名/页码）对检索是噪声
    const cleaned = stripPageHeadersFooters(pages);

    const pageCount = doc.numPages;

    return {
      // 每页前加 ## 标题（页码），供索引器作为 section
      markdown: cleaned.map((p, i) => `## 第 ${i + 1} 页\n\n${p}`).join('\n\n'),
      format: 'pdf',
      parser: 'lightweight:pdfjs',
      pageCount,
    };
  }

  /** DOCX：mammoth 转 HTML → 简化成 markdown（保留标题/列表） */
  private async parseDocx(buffer: Buffer): Promise<ParsedDocument> {
    const mammoth = (await import('mammoth')).default;
    const result = await mammoth.convertToHtml({ buffer });
    const md = htmlToMarkdown(result.value);
    return {
      markdown: md,
      format: 'markdown',
      parser: 'lightweight:mammoth',
      pageCount: null,
    };
  }
}

/** HTML（mammoth 输出）→ 简化 markdown：保留标题层级/段落/列表/表格 */
export function htmlToMarkdown(html: string): string {
  // 剥离脚本/样式
  let s = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  // 表格 → 规范 markdown 表格（表头 + 分隔行 + 数据行），企业文档的费率表/参数表依赖此结构
  s = s.replace(/<table[\s\S]*?<\/table>/gi, (tbl) => tableToMarkdown(tbl));
  // 标题 → markdown #
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lv, content) => {
    return `${'#'.repeat(Number(lv))} ${stripTags(content).trim()}\n\n`;
  });
  // 段落
  s = s.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_, content) => `${stripTags(content).trim()}\n\n`);
  // 列表项
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, content) => `- ${stripTags(content).trim()}\n`);
  // 粗体/斜体
  s = s.replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**');
  s = s.replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*');
  // 剩余标签
  s = s.replace(/<[^>]+>/g, '');
  // 多余空行
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** <table> → markdown 表格：首行作表头，补分隔行，列数对齐 */
function tableToMarkdown(tbl: string): string {
  const rows = [...tbl.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((m) =>
      [...m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => stripTags(c[1]).trim()),
    )
    .filter((r) => r.length > 0);
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const padded = rows.map((r) => {
    const cells = [...r];
    while (cells.length < width) cells.push('');
    return cells;
  });
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const header = line(padded[0]);
  const sep = `| ${padded[0].map(() => '---').join(' | ')} |`;
  return `${[header, sep, ...padded.slice(1).map(line)].join('\n')}\n\n`;
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, '').trim();
}

/**
 * 页眉页脚清洗：跨页重复出现的页首/页尾行是检索噪声（公司名、文档标题、页码）。
 * 策略（保守，误删比漏删伤害大）：
 *   - 只在页数 ≥ 3 时启用
 *   - 每页取首行/末行的归一化形式（去数字/空白），在 ≥ 60% 页重复 → 判定为页眉/页脚，从所有页删除
 *   - 纯页码行（"3"、"第 3 页"、"- 3 -"）无条件从页首/页尾两行内删除
 */
export function stripPageHeadersFooters(pages: string[]): string[] {
  if (pages.length < 3) return pages;
  const normalize = (line: string) => line.replace(/[\d\s]/g, ''); // 去数字与空白：页码不同行归一后相同
  const headerCount = new Map<string, number>();
  const footerCount = new Map<string, number>();
  const pageNumRe = /^[-—–\s]*(第\s*\d+\s*页|\d+|Page\s*\d+)[-—–\s]*$/i;

  for (const page of pages) {
    const lines = page.split('\n');
    const first = lines[0]?.trim() ?? '';
    const last = lines[lines.length - 1]?.trim() ?? '';
    if (first) headerCount.set(normalize(first), (headerCount.get(normalize(first)) ?? 0) + 1);
    if (last) footerCount.set(normalize(last), (footerCount.get(normalize(last)) ?? 0) + 1);
  }
  const threshold = Math.ceil(pages.length * 0.6);
  const isHeader = (line: string) => {
    const n = normalize(line);
    return n !== '' && (headerCount.get(n) ?? 0) >= threshold;
  };
  const isFooter = (line: string) => {
    const n = normalize(line);
    return n !== '' && (footerCount.get(n) ?? 0) >= threshold;
  };

  return pages.map((page) => {
    let lines = page.split('\n');
    // 页首最多剥 2 行，页尾最多剥 2 行（只删命中的）
    for (let i = 0; i < 2 && lines.length; i++) {
      const first = lines[0].trim();
      if (pageNumRe.test(first) || isHeader(first)) lines.shift();
      else break;
    }
    for (let i = 0; i < 2 && lines.length; i++) {
      const last = lines[lines.length - 1].trim();
      if (pageNumRe.test(last) || isFooter(last)) lines.pop();
      else break;
    }
    return lines.join('\n').trim();
  });
}

export const lightweightParser: DocumentParser = new LightweightParser();
