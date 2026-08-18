/**
 * KnowledgeChunk / 知识单元核心数据类型定义。
 *
 * 核心设计原则：
 *   1. 结构优先：以 Markdown 标题、章节、列表、表格、代码、FAQ、条款为天然边界。
 *   2. 长度是上限约束，而非固定切分点（普通正文 target ~400 tokens，区间 300~600 tokens）。
 *   3. 原始内容（rawContent）与检索表示（retrievalText）严格分离：
 *      - rawContent: 原始纯净正文/表格/列表（用于 Citation 引用与 Evidence 事实校验）
 *      - retrievalText: 章节路径 + 结构化键值/QA前缀 + 检索增强文本（用于 Embedding + BM25 检索）
 *   4. 建立 Document → Section → Semantic Unit → Chunk 树状层级与 Parent/Child/Sibling 关联。
 */

export type ChunkType = 'paragraph' | 'faq' | 'table' | 'list' | 'code' | 'rule';

export interface KnowledgeChunk {
  /** 唯一 Chunk ID（如 chunk_a1b2c3d4） */
  id: string;
  /** 所属文档 ID */
  documentId: string;
  /** 所属章节节点 ID */
  sectionId: string | null;
  /** 父级语义单元或父块 ID（用于 Parent/Child 恢复与扩展） */
  parentId: string | null;
  /** 在文档内的绝对顺序索引（0, 1, 2...） */
  chunkIndex: number;
  /** 知识单元类型 */
  type: ChunkType;
  /** 原始文本/表格内容（保持源文档纯净，用于最终引用和证据校验） */
  rawContent: string;
  /** 检索专用文本（含标题路径、Contextual Prefix、表格键值对等，用于 Embedding 和 BM25） */
  retrievalText: string;
  /** 章节层级路径（如 ["第三章 财务制度", "3.2 差旅报销", "3.2.1 报销材料"]） */
  sectionPath: string[];
  /** 物理前驱 Chunk ID */
  prevId: string | null;
  /** 物理后继 Chunk ID */
  nextId: string | null;
  /** 估算 Token 数 */
  tokenCount: number;
  /** 页码（PDF 等来源） */
  page: number | null;
  /** 扩展元数据（如表头定义、问答对、条款号、代码语言等） */
  metadata: Record<string, unknown>;
}

/** 语义单元（Semantic Unit）：在切片前的完整逻辑单元（一个段落、一个表格、一个QA等） */
export interface SemanticUnit {
  id: string;
  type: ChunkType;
  rawContent: string;
  sectionPath: string[];
  page: number | null;
  metadata?: Record<string, unknown>;
}

/** 章节节点（Section Node）：按标题树组织的章节 */
export interface SectionNode {
  id: string;
  heading: string | null;
  headingLevel: number;
  sectionPath: string[];
  rawContent: string;
  units: SemanticUnit[];
  page: number | null;
}

/** 文档树（Document Tree）：解析后的完整层级树 */
export interface DocumentTree {
  title?: string;
  sections: SectionNode[];
}

/** Chunk 质量检查问题类型 */
export type ChunkQualityIssueType =
  | 'truncated_sentence'
  | 'broken_table'
  | 'broken_list'
  | 'missing_section'
  | 'abnormal_tokens'
  | 'empty_content'
  | 'duplicate';

export interface ChunkQualityIssue {
  type: ChunkQualityIssueType;
  severity: 'warning' | 'error';
  message: string;
  chunkIndex?: number;
  chunkId?: string;
}

export interface ChunkQualityReport {
  valid: boolean;
  issues: ChunkQualityIssue[];
  warnings: string[];
  totalChunks: number;
}
