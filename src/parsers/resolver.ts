/**
 * 解析器选择器：按文件类型/大小/是否扫描件，路由到轻量或重解析器。
 *
 * 路由策略：
 *   - 纯文本/markdown → 轻量（直接读）
 *   - DOCX → 轻量（mammoth）
 *   - PDF → 轻量（pdfjs 提取文本）；若超过大小阈值或检测无文本层（扫描件）→ 重解析器
 *   - 图片（扫描件）→ 重解析器（LlamaParse）
 *   - 其他格式 → 重解析器
 *
 * 默认：轻量优先（免费快）。重解析器需配置 LLAMAPARSE_API_KEY 才启用，
 * 未配置时复杂文档降级为轻量（可能解析质量差，但不阻塞）。
 */

import path from 'node:path';
import type { DocumentParser, ParsedDocument } from './parser';
import { lightweightParser } from './lightweight';

export interface ResolverConfig {
  /** 重解析器（LlamaParse/Unstructured），可选 */
  heavyParser?: DocumentParser;
  /** PDF 走重解析的大小阈值（字节），默认 10MB */
  heavyPdfSizeThreshold?: number;
}

export class ParserResolver {
  private lightweight: DocumentParser;
  private heavy?: DocumentParser;
  private heavyPdfSizeThreshold: number;

  constructor(config: ResolverConfig = {}) {
    this.lightweight = lightweightParser;
    this.heavy = config.heavyParser;
    this.heavyPdfSizeThreshold = config.heavyPdfSizeThreshold ?? 10 * 1024 * 1024;
  }

  /** 按文件名 + buffer 选择解析器 */
  private pickParser(fileName: string, buffer: Buffer): DocumentParser {
    const ext = path.extname(fileName).toLowerCase();

    // 纯文本 → 轻量
    if (ext === '.md' || ext === '.txt') return this.lightweight;
    // DOCX → 轻量
    if (ext === '.docx') return this.lightweight;

    // PDF：大文件或无文本层（扫描件）→ 重解析
    if (ext === '.pdf') {
      if (this.heavy && buffer.length > this.heavyPdfSizeThreshold) {
        return this.heavy;
      }
      // 小 PDF：先轻量解析，若无文本层（扫描件）→ 重解析
      // （轻量解析不含扫描件检测，这里简化：小 PDF 一律轻量，扫描件由调用方显式指定）
      return this.lightweight;
    }

    // 图片/PPT/Excel → 重解析（轻量不支持）
    if (this.heavy && this.heavy.supportedExtensions().includes(ext)) {
      return this.heavy;
    }

    // 其他：轻量兜底（可能抛"不支持"，由调用方处理）
    return this.lightweight;
  }

  /** 解析文件 → 结构化 markdown */
  async parse(buffer: Buffer, fileName: string): Promise<ParsedDocument> {
    const parser = this.pickParser(fileName, buffer);
    try {
      return await parser.parse(buffer, fileName);
    } catch (err) {
      // 轻量失败 → 降级重解析
      if (parser === this.lightweight && this.heavy && this.heavy.supportedExtensions().includes(path.extname(fileName).toLowerCase())) {
        console.warn(`[resolver] 轻量解析失败，降级重解析: ${fileName} — ${(err as Error).message}`);
        return this.heavy.parse(buffer, fileName);
      }
      throw err;
    }
  }
}
