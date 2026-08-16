/**
 * 文档流水线：解析 + 格式感知切分，一步到位。
 *
 * 这是真实上传接口（HTTP/CLI）的入口：
 *   upload(buffer, filename) → parseAndChunk → 批量 embedding → 入库
 *
 * 把 ParserResolver（解析）+ chunkByFormat（切分）合成一步，
 * 调用方不用关心格式细节，直接拿到可入库的 ChunkInput[]。
 */

import { ParserResolver } from './parsers/resolver';
import type { DocumentParser, ParsedDocument } from './parsers/parser';
import { chunkByFormat } from './search/indexer';
import type { ChunkInput } from './search/indexer';
import { createLlamaParseParser } from './parsers/llamaparse';

export interface PipelineConfig {
  /** LlamaParse API key（可选，配置了才启用重解析） */
  llamaparseApiKey?: string;
  /** 重解析器（自定义覆盖） */
  heavyParser?: DocumentParser;
  /** PDF 走重解析的大小阈值（字节） */
  heavyPdfSizeThreshold?: number;
}

export interface PipelineResult {
  chunks: ChunkInput[];
  parsed: ParsedDocument;
  fileName: string;
}

export class DocumentPipeline {
  private resolver: ParserResolver;

  constructor(config: PipelineConfig = {}) {
    let heavy: DocumentParser | undefined = config.heavyParser;
    if (!heavy && config.llamaparseApiKey) {
      heavy = createLlamaParseParser({ apiKey: config.llamaparseApiKey });
    }
    this.resolver = new ParserResolver({
      heavyParser: heavy,
      heavyPdfSizeThreshold: config.heavyPdfSizeThreshold,
    });
  }

  /** 解析 + 切分，一步返回可入库的 chunks */
  async parseAndChunk(buffer: Buffer, fileName: string): Promise<PipelineResult> {
    const parsed = await this.resolver.parse(buffer, fileName);
    const chunks = chunkByFormat(parsed);
    return { chunks, parsed, fileName };
  }

  /** 解析 + 切分 + embedding + 入库（完整索引一步） */
  async indexFile(
    buffer: Buffer,
    fileName: string,
    opts: {
      title: string;
      knowledgeBase: string;
      indexDocument: (input: {
        title: string;
        knowledgeBase: string;
        source: string;
        content: string;
        format?: ParsedDocument['format'];
        pageCount?: number | null;
      }) => Promise<{ docId: string; chunkCount: number }>;
    },
  ): Promise<{ docId: string; chunkCount: number; parsed: ParsedDocument }> {
    const { chunks, parsed } = await this.parseAndChunk(buffer, fileName);
    // 用切分后的完整 markdown（含父块结构）再入库
    const { docId, chunkCount } = await opts.indexDocument({
      title: opts.title,
      knowledgeBase: opts.knowledgeBase,
      source: fileName,
      content: parsed.markdown,
      format: parsed.format,
      pageCount: parsed.pageCount,
    });
    return { docId, chunkCount, parsed };
  }
}

export function createPipeline(config: PipelineConfig = {}): DocumentPipeline {
  return new DocumentPipeline(config);
}
