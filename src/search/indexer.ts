/**
 * 文档索引器：Markdown → 结构切分 → 批量 embedding → 写入 SQLite。
 *
 * 切分策略（章节为检索单元）：
 *   1. 按 Markdown 标题层级（#/##/###）切块，标题路径作为 section_path 元数据
 *   2. 短章节（≤ targetLen×2）整块入库，上下文完整
 *   3. 长章节按段落/句子切片（~500 字、10% 重叠），每片带标题路径前缀——
 *      检索粒度回到片段级，切片唯一不重复
 *   4. 无标题文档整篇按长度兜底切片，不会退化成单个巨型 chunk
 *
 * 上下文完整性由检索端保证：postProcess 相邻 chunk 合并（同文档 chunkIndex 连续）在
 * 查询时把命中片段及邻块拼回完整上下文，等价于"子块检索、父块喂模"的效果。
 *
 * 流程：markdown → 标题切分 → （长章节）二次切片 → embedding → 入库
 */

import type { Embedder } from './embedder';
import type { ChunkRecord, DocRecord, SQLiteStore } from './sqlite-store';
import type { DocumentFormat } from '../parsers/parser';
import { randomUUID, createHash } from 'node:crypto';
import { estimateTokens, sliceByTokens } from './tokens';
import { attachContext, type Contextualizer } from './contextualizer';
import {
  buildKnowledgeChunks,
  buildDocumentTree,
  chunkSemanticUnit,
  checkChunkQuality,
  preprocessMarkdown,
  type ChunkType,
  type KnowledgeChunk,
} from './chunker';

export interface DocumentInput {
  id?: string;
  title: string;
  knowledgeBase: string;
  source?: string; // 文件路径等
  /** 结构化 markdown（含 # 标题层级） */
  content: string;
  /** 来源格式：决定切分策略（缺省按 markdown 处理） */
  format?: DocumentFormat;
  /** 页面数（PDF） */
  pageCount?: number | null;
}

export interface ChunkInput {
  section: string | null;
  /** 完整章节路径（多级标题） */
  sectionPath?: string[] | null;
  page: number | null;
  /** 入库检索内容（标题头 + 检索增强文本） */
  content: string;
  /** 原始文本（用于最终引用与证据校验） */
  rawContent?: string;
  /** 检索文本（用于 BM25 和 Embedding） */
  retrievalText?: string;
  /** 知识单元类型 */
  chunkType?: ChunkType;
  /** 父级节点 ID */
  parentId?: string | null;
  /** 章节节点 ID */
  sectionId?: string | null;
  /** 前驱 Chunk ID */
  prevId?: string | null;
  /** 后继 Chunk ID */
  nextId?: string | null;
  /** 估算 Token 数 */
  tokenCount?: number;
  /** 扩展元数据 */
  metadata?: Record<string, unknown>;
}

/** 按 Markdown 标题层级切块（保留向后兼容） */
export function splitByMarkdownHeadings(markdown: string): {
  heading: string | null;
  headingLevel: number;
  sectionPath: string[] | null;
  content: string;
}[] {
  const tree = buildDocumentTree(preprocessMarkdown(markdown));
  return tree.sections.map((s) => ({
    heading: s.heading,
    headingLevel: s.headingLevel,
    sectionPath: s.sectionPath.length ? s.sectionPath : null,
    content: s.rawContent,
  }));
}

/** 中文自适应切分（保留向后兼容） */
export function splitIntoChunks(
  text: string,
  targetTokens = 400,
  overlap = 0.1,
): ChunkInput[] {
  const res = buildKnowledgeChunks({
    markdown: text,
    targetTokens,
    overlap,
    format: 'text',
  });
  return res.chunks.map((kc) => ({
    section: null,
    sectionPath: null,
    page: null,
    content: kc.retrievalText,
    rawContent: kc.rawContent,
    retrievalText: kc.retrievalText,
    chunkType: kc.type,
    parentId: kc.parentId,
    sectionId: kc.sectionId,
    prevId: kc.prevId,
    nextId: kc.nextId,
    tokenCount: kc.tokenCount,
    metadata: kc.metadata,
  }));
}

/** 完整索引流程：markdown → Knowledge Unit 切块 */
export function chunkMarkdown(markdown: string, targetTokens = 400, overlap = 0.1): ChunkInput[] {
  return chunkByFormat(
    { markdown, format: 'markdown', pageCount: null },
    targetTokens,
    overlap,
  );
}

/**
 * 格式感知切分：按文档来源格式选择切分策略。
 *   - markdown/text → 结构化 KnowledgeChunk 切分
 *   - pdf → 按页切分 + 页内标题层级
 *   - excel → 表格感知切分
 */
export function chunkByFormat(
  parsed: { markdown: string; format: DocumentFormat; pageCount: number | null },
  targetTokens = 400,
  overlap = 0.1,
): ChunkInput[] {
  const res = buildKnowledgeChunks({
    markdown: parsed.markdown,
    format: parsed.format,
    pageCount: parsed.pageCount,
    targetTokens,
    overlap,
  });

  return res.chunks.map((kc) => ({
    section: kc.sectionPath[kc.sectionPath.length - 1] ?? null,
    sectionPath: kc.sectionPath.length ? kc.sectionPath : null,
    page: kc.page,
    content: kc.retrievalText,
    rawContent: kc.rawContent,
    retrievalText: kc.retrievalText,
    chunkType: kc.type,
    parentId: kc.parentId,
    sectionId: kc.sectionId,
    prevId: kc.prevId,
    nextId: kc.nextId,
    tokenCount: kc.tokenCount,
    metadata: kc.metadata,
  }));
}

export interface IndexerOptions {
  /** 语境增强器（可选）：入库时 LLM 给每块生成主题定位语境，拼进块内容再 embedding */
  contextualizer?: Contextualizer;
  /** 语境增强的块数上限（成本护栏），超过则跳过增强。默认 500 */
  maxContextualizeChunks?: number;
}

export class Indexer {
  constructor(
    private store: SQLiteStore,
    private embedder: Embedder,
    private opts: IndexerOptions = {},
  ) {}

  /**
   * 索引一篇文档（切分 → 质量检查 → 去重/版本判定 → 批量 embedding → 入库）。
   */
  async indexDocument(input: DocumentInput): Promise<IndexDocumentResult> {
    // 0. 内容指纹去重
    const contentHash = createHash('sha256').update(input.content, 'utf-8').digest('hex');
    const existingByHash = this.store.findDocumentByHash(contentHash);
    if (existingByHash) {
      return {
        docId: existingByHash.id,
        chunkCount: existingByHash.totalChunks,
        version: existingByHash.version,
        deduped: true,
        warnings: [],
      };
    }

    // 1. 结构化切分与质量检查
    const buildRes = buildKnowledgeChunks({
      markdown: input.content,
      format: input.format ?? 'markdown',
      pageCount: input.pageCount ?? null,
      documentTitle: input.title,
    });

    const chunks = buildRes.chunks.map((kc) => ({
      section: kc.sectionPath[kc.sectionPath.length - 1] ?? null,
      sectionPath: kc.sectionPath.length ? kc.sectionPath : null,
      page: kc.page,
      content: kc.retrievalText,
      rawContent: kc.rawContent,
      retrievalText: kc.retrievalText,
      chunkType: kc.type,
      parentId: kc.parentId,
      sectionId: kc.sectionId,
      prevId: kc.prevId,
      nextId: kc.nextId,
      tokenCount: kc.tokenCount,
      metadata: kc.metadata,
    }));

    // 2. 空内容护栏与质量检查警告
    const warnings: string[] = [...buildRes.report.warnings];
    if (!chunks.length) {
      throw new Error('解析后无有效内容（文档为空或仅含不可见字符），已拒绝入库');
    }
    const avgLen = Math.round(chunks.reduce((a, c) => a + (c.rawContent?.length ?? c.content.length), 0) / chunks.length);
    if (avgLen < 20) {
      warnings.push(`平均块长仅 ${avgLen} 字，解析质量可能异常，建议人工核对`);
    }
    if (chunks.length === 1 && (chunks[0].rawContent?.length ?? chunks[0].content.length) > 8000) {
      warnings.push('整篇仅 1 块且超长（无标题结构），检索精度受限，建议结构化源文档');
    }

    // 3. 语境增强（可选）：LLM 给每块生成主题定位，拼进 retrievalText 再 embedding
    //    重要设计：语境增强只注入 retrievalText/content，rawContent 严格保持纯净！
    let contextualized = 0;
    if (this.opts.contextualizer && chunks.length <= (this.opts.maxContextualizeChunks ?? 500)) {
      const contexts = await this.opts.contextualizer.contextualize(
        chunks.map((c) => ({ content: c.rawContent ?? c.content, sectionPath: c.sectionPath })),
        input.title,
      );
      contextualized = contexts.filter(Boolean).length;
      chunks.forEach((c, i) => {
        c.retrievalText = attachContext(c.retrievalText ?? c.content, contexts[i]);
        c.content = c.retrievalText;
      });
      if (contextualized < chunks.length) {
        warnings.push(`语境增强部分降级：${chunks.length - contextualized}/${chunks.length} 块未生成语境（LLM 失败或超时）`);
      }
    } else if (this.opts.contextualizer) {
      warnings.push(`块数 ${chunks.length} 超过语境增强上限，已跳过增强`);
    }

    // 4. 批量 embedding —— 基于 retrievalText 计算向量
    const embeddings = await this.embedder.embed(chunks.map((c) => c.retrievalText ?? c.content));

    // 5. 版本判定：同 title + knowledge_base → 原地替换
    const existingByTitle = this.store.findDocumentByTitle(input.title, input.knowledgeBase);
    const now = new Date().toISOString();
    let docId: string;
    let version: number;
    let replaced = false;
    if (existingByTitle) {
      docId = existingByTitle.id;
      version = existingByTitle.version + 1;
      replaced = true;
    } else {
      docId = input.id ?? `doc_${randomUUID().slice(0, 8)}`;
      version = 1;
    }

    // 6. 组装记录
    const records: ChunkRecord[] = chunks.map((c, i) => ({
      id: `chunk_${randomUUID().slice(0, 8)}`,
      docId,
      title: input.title,
      knowledgeBase: input.knowledgeBase,
      section: c.section,
      sectionPath: c.sectionPath ?? null,
      page: c.page,
      chunkIndex: i,
      content: c.content,
      rawContent: c.rawContent ?? c.content,
      retrievalText: c.retrievalText ?? c.content,
      chunkType: c.chunkType ?? 'paragraph',
      parentId: c.parentId ?? null,
      sectionId: c.sectionId ?? null,
      prevId: c.prevId ?? null,
      nextId: c.nextId ?? null,
      tokenCount: c.tokenCount ?? estimateTokens(c.rawContent ?? c.content),
      metadata: c.metadata,
      embedding: embeddings[i],
    }));

    // 7. 入库（事务）
    const doc: DocRecord = {
      id: docId,
      title: input.title,
      knowledgeBase: input.knowledgeBase,
      source: input.source ?? '',
      totalChunks: records.length,
      createdAt: now,
      contentHash,
      version,
    };
    if (replaced) {
      this.store.replaceDocument(doc, records);
    } else {
      this.store.insertDocument(doc, records);
    }

    return {
      docId,
      chunkCount: records.length,
      version,
      deduped: false,
      replaced,
      warnings,
      avgChunkLength: avgLen,
      contextualizedChunks: contextualized,
    };
  }

  /** 重建：删除数据库文件 */
  async rebuild(): Promise<void> {
    const fs = await import('node:fs');
    if (fs.existsSync(this.store.filePath)) {
      fs.rmSync(this.store.filePath, { force: true });
      fs.rmSync(this.store.filePath + '-wal', { force: true });
      fs.rmSync(this.store.filePath + '-shm', { force: true });
    }
  }
}

/** indexDocument 结果 */
export interface IndexDocumentResult {
  docId: string;
  chunkCount: number;
  version: number;
  deduped: boolean;
  replaced?: boolean;
  avgChunkLength?: number;
  contextualizedChunks?: number;
  warnings: string[];
}

