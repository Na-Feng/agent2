/**
 * DocumentParser 接口：文档解析的统一抽象。
 *
 * 分层哲学（对齐 Dify）：
 *   - 解析器可替换：轻量（pdfjs/mammoth）或重（LlamaParse/Unstructured），
 *     流水线只依赖本接口，换实现不影响下游。
 *   - 输出统一结构化 Markdown：标题层级（#/##/###）作为 section 元数据，
 *     供索引器按结构切分、检索时保留引用（章节）。
 *
 * 实现：
 *   - lightweight.ts  —— pdfjs-dist(PDF) / mammoth(DOCX)，免费快
 *   - llamaparse.ts   —— LlamaParse 云 API，复杂文档质量优先
 *   - resolver.ts     —— 按文件类型/大小路由
 */

/** 文档来源格式（决定切分策略） */
export type DocumentFormat = 'markdown' | 'text' | 'pdf' | 'excel';

/** 解析后的文档结构 */
export interface ParsedDocument {
  /** 统一结构化 Markdown（标题 #/##/###、表格 |、代码块 ```） */
  markdown: string;
  /** 来源格式：下游按此选择切分策略 */
  format: DocumentFormat;
  /** 解析器信息（调试/审计用） */
  parser: string;
  /** 页面数（PDF）或 null */
  pageCount: number | null;
}

/** 支持的解析器类型 */
export type ParserKind = 'lightweight' | 'llamaparse' | 'unstructured';

export interface DocumentParser {
  readonly kind: ParserKind;
  /** 该解析器支持的文件扩展名（小写，含点） */
  supportedExtensions(): string[];
  /** 解析文件 Buffer → 结构化 markdown */
  parse(buffer: Buffer, fileName: string): Promise<ParsedDocument>;
}
