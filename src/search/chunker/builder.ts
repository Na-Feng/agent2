/**
 * Knowledge Chunk Builder：
 *   执行完整切分管线：
 *   Markdown → 预清洗 → Document Tree → Semantic Units → 专用切分器 → 建立 Parent/Child/Sibling 关系 → 质量检查 → KnowledgeChunk[]
 */

import { randomUUID } from 'node:crypto';
import type { DocumentFormat } from '../../parsers/parser';
import type { KnowledgeChunk, ChunkQualityReport } from './types';
import { buildDocumentTree } from './tree-builder';
import { chunkSemanticUnit } from './specialized-chunkers';
import { checkChunkQuality } from './quality-checker';
import { estimateTokens } from '../tokens';

export interface BuildKnowledgeChunksOptions {
  markdown: string;
  documentId?: string;
  documentTitle?: string;
  targetTokens?: number;
  overlap?: number;
  format?: DocumentFormat;
  pageCount?: number | null;
}

export interface BuildKnowledgeChunksResult {
  chunks: KnowledgeChunk[];
  report: ChunkQualityReport;
}

/** 统一切分入口：生成结构化 KnowledgeChunk 列表 */
export function buildKnowledgeChunks(options: BuildKnowledgeChunksOptions): BuildKnowledgeChunksResult {
  const {
    markdown,
    documentId = `doc_${randomUUID().slice(0, 8)}`,
    documentTitle,
    targetTokens = 400,
    overlap = 0.1,
    format = 'markdown',
    pageCount = null,
  } = options;

  const cleanedMarkdown = preprocessMarkdown(markdown);

  // 根据格式分派解析
  let trees: ReturnType<typeof buildDocumentTree>[] = [];

  if (format === 'pdf') {
    trees = parsePdfToTrees(cleanedMarkdown, documentTitle);
  } else {
    trees = [buildDocumentTree(cleanedMarkdown, documentTitle)];
  }

  const rawChunks: Omit<KnowledgeChunk, 'chunkIndex' | 'prevId' | 'nextId'>[] = [];

  for (const tree of trees) {
    for (const section of tree.sections) {
      for (const unit of section.units) {
        const chunkItems = chunkSemanticUnit(unit, { targetTokens, overlap });

        for (const item of chunkItems) {
          const chunkId = `chunk_${randomUUID().slice(0, 8)}`;
          rawChunks.push({
            id: chunkId,
            documentId,
            sectionId: section.id,
            parentId: unit.id,
            type: item.type,
            rawContent: item.rawContent,
            retrievalText: item.retrievalText,
            sectionPath: section.sectionPath,
            tokenCount: item.tokenCount || estimateTokens(item.rawContent),
            page: section.page,
            metadata: { ...unit.metadata, ...item.metadata },
          });
        }
      }
    }
  }

  // 链接前后索引与 Sibling 指针
  const chunks: KnowledgeChunk[] = rawChunks.map((c, i) => ({
    ...c,
    chunkIndex: i,
    prevId: i > 0 ? rawChunks[i - 1].id : null,
    nextId: i < rawChunks.length - 1 ? rawChunks[i + 1].id : null,
  }));

  // 运行质量检查器
  const report = checkChunkQuality(chunks);

  return { chunks, report };
}

/** PDF 格式分页解析为多个 DocumentTree */
function parsePdfToTrees(markdown: string, documentTitle?: string): ReturnType<typeof buildDocumentTree>[] {
  const parts = markdown.split(/^## 第 (\d+) 页\n\n/m);
  const pageBlocks: { page: number; content: string }[] = [];

  for (let i = 1; i < parts.length; i += 2) {
    const pageNum = Number(parts[i]);
    const content = (parts[i + 1] ?? '').trim();
    if (content) pageBlocks.push({ page: pageNum, content });
  }

  if (!pageBlocks.length) {
    pageBlocks.push({ page: 1, content: markdown.trim() });
  }

  return pageBlocks.map((b) => buildDocumentTree(b.content, documentTitle, b.page));
}

/** 入库前 Markdown 清洗 */
export function preprocessMarkdown(md: string): string {
  return md
    .replace(/\r\n/g, '\n')
    .replace(/^---\n[\s\S]*?\n---\n/, '') // 移除 frontmatter
    .replace(/<!--[\s\S]*?-->/g, '')      // 移除 HTML 注释
    .replace(/<img\s[^>]*>/gi, '')        // 移除 img 标签
    .trim();
}
