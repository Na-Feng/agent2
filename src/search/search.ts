/**
 * 混合检索：向量检索 + BM25 全文检索 → RRF 融合。
 *
 * 向量：SQLite 读全部 chunk 向量，应用层算余弦相似度 top-k
 *      （小规模可行；规模大了换 pgvector/faiss）
 * BM25：FTS5 原生 bm25() 打分 top-k
 * 融合：RRF（Reciprocal Rank Fusion）——两路 top-k 并集，按 1/(k+rank) 加权，
 *      不依赖两路分数尺度对齐，稳定。
 *
 * 返回统一 SearchResult，含引用元数据（docId/title/section/page）。
 */

import type { SQLiteStore, ChunkRecord, ChunkMetadata } from './sqlite-store';
import type { Reranker } from './reranker';
import type { ChunkType } from './chunker/types';
import { postProcess } from './postprocess';

export interface SearchResult {
  chunkId: string;
  docId: string;
  title: string;
  knowledgeBase: string;
  section: string | null;
  /** 完整章节路径（多级标题，如 ["第三章 财务制度", "3.2 差旅报销"]） */
  sectionPath: string[] | null;
  /** 在文档内的索引（相邻合并用） */
  chunkIndex: number;
  page: number | null;
  /** 检索内容（retrievalText） */
  content: string;
  /** 原始文本（用于最终提示词上下文与证据校验） */
  rawContent?: string;
  /** 检索专用文本 */
  retrievalText?: string;
  /** 知识单元类型 */
  chunkType?: ChunkType;
  /** 父级节点 ID */
  parentId?: string | null;
  /** 章节节点 ID */
  sectionId?: string | null;
  /** 前驱 ID */
  prevId?: string | null;
  /** 后继 ID */
  nextId?: string | null;
  /** 元数据 */
  metadata?: Record<string, unknown>;
  score: number; // RRF 融合分
  vectorScore?: number; // 余弦相似度（调试用）
  bm25Score?: number;
}

export interface HybridSearchOptions {
  query: string;
  topK?: number; // 默认 5
  knowledgeBase?: string; // 过滤指定知识库
  /** 按章节过滤：匹配 section_path 中任一级标题（支持完整路径或单级） */
  section?: string;
  vectorTopK?: number; // 向量路 top-k，默认 topK*4
  ftsTopK?: number; // BM25 路 top-k，默认 topK*4
  rrfK?: number; // RRF 常数，默认 60
  minScore?: number; // RRF 最小分过滤，默认 0（不过滤）
  /** 传给 LLM 的最大上下文 token（后处理 token 预算），默认 2000 */
  maxContextTokens?: number;
  /** 调试：返回前打印两路 top-3 */
  debug?: boolean;
  /** 可选：Router 等待期间完成的 BM25 预热结果 */
  bm25Prefetch?: HybridSearchPrefetch;
}

export interface HybridSearchPrefetch {
  query: string;
  knowledgeBase?: string;
  section?: string;
  ftsTopK: number;
  results: { chunkId: string; score: number }[];
}

export type HybridSearchPrefetchOptions = Pick<HybridSearchOptions, 'query' | 'topK' | 'ftsTopK' | 'knowledgeBase' | 'section'>;

/** 余弦相似度 */
export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** RRF 融合：把两路 ranked 结果合并打分 */
function rrfFusion(
  vectorRanked: { chunkId: string; score: number }[],
  ftsRanked: { chunkId: string; score: number }[],
  k: number,
): Map<string, { rrf: number; vectorScore?: number; bm25Score?: number }> {
  const fused = new Map<string, { rrf: number; vectorScore?: number; bm25Score?: number }>();

  vectorRanked.forEach((item, idx) => {
    const rank = idx + 1;
    const entry = fused.get(item.chunkId) ?? { rrf: 0 };
    entry.rrf += 1 / (k + rank);
    entry.vectorScore = item.score;
    fused.set(item.chunkId, entry);
  });
  ftsRanked.forEach((item, idx) => {
    const rank = idx + 1;
    const entry = fused.get(item.chunkId) ?? { rrf: 0 };
    entry.rrf += 1 / (k + rank);
    entry.bm25Score = item.score;
    fused.set(item.chunkId, entry);
  });

  return fused;
}

export class HybridSearch {
  constructor(
    private store: SQLiteStore,
    private getEmbedding: (text: string) => Promise<Float32Array>,
    private reranker?: Reranker,
  ) {}

  /**
   * 低成本 BM25 预热：可以与 Router/Query 改写并行执行。
   * 结果带过滤条件；Query 未改写时直接复用，Query 改写时作为另一条 BM25 候选路参与融合。
   */
  async prefetchBm25(options: HybridSearchPrefetchOptions): Promise<HybridSearchPrefetch> {
    const topK = options.topK ?? 5;
    const ftsTopK = options.ftsTopK ?? topK * 4;
    const metadata = this.store.getAllChunkMetadata();
    const chunkById = new Map(metadata.map((c) => [c.id, c]));
    return {
      query: options.query,
      knowledgeBase: options.knowledgeBase,
      section: options.section,
      ftsTopK,
      results: this.searchBm25Ranked(options, ftsTopK, chunkById),
    };
  }

  /** 查询向量（文本 → 向量），可覆盖（测试用） */
  async search(options: HybridSearchOptions): Promise<SearchResult[]> {
    const topK = options.topK ?? 5;
    // 候选集要比最终 topK 大，RRF 才能有效区分排序（rank 区间太窄会拉不开）
    const vectorTopK = options.vectorTopK ?? topK * 4;
    const ftsTopK = options.ftsTopK ?? topK * 4;
    const rrfK = options.rrfK ?? 60;

    const allChunks = this.store.getAllChunks();
    const chunkById = new Map(allChunks.map((c) => [c.id, c]));
    const matchesFilter = (c: ChunkRecord): boolean => {
      if (options.knowledgeBase && c.knowledgeBase !== options.knowledgeBase) return false;
      if (options.section) {
        const path = c.sectionPath ?? [];
        const matches = path.some((s) => s.includes(options.section!) || options.section!.includes(s));
        if (!matches) return false;
      }
      return true;
    };
    const candidateChunks = options.knowledgeBase || options.section ? allChunks.filter(matchesFilter) : allChunks;

    // 向量 Embedding 与本地 BM25 并发，避免外部网络等待期间阻塞 FTS。
    const queryVecPromise = this.getEmbedding(options.query);
    const prefetch = options.bm25Prefetch;
    const canUsePrefetch = Boolean(
      prefetch &&
      prefetch.knowledgeBase === options.knowledgeBase &&
      prefetch.section === options.section,
    );
    const ftsPromise = Promise.resolve().then(() => {
      if (canUsePrefetch && prefetch!.query === options.query && prefetch!.ftsTopK >= ftsTopK) {
        return prefetch!.results.slice(0, ftsTopK);
      }
      const current = this.searchBm25Ranked(options, ftsTopK, chunkById);
      // Query 改写后仍融合原始 Query 的 BM25 结果，避免预热候选被浪费。
      return canUsePrefetch
        ? mergeRankedLists(current, prefetch!.results, ftsTopK)
        : current;
    });
    const [queryVec, ftsRanked] = await Promise.all([queryVecPromise, ftsPromise]);

    // 向量路：全量余弦 top-k（小规模直接算）
    const scored = candidateChunks.map((c) => ({ chunk: c, score: cosine(queryVec, c.embedding) }));
    scored.sort((a, b) => b.score - a.score);
    const vectorRanked = scored.slice(0, vectorTopK).map((s) => ({ chunkId: s.chunk.id, score: s.score }));

    if (options.debug) {
      const byId = new Map(allChunks.map((c) => [c.id, c]));
      console.log('[debug] 向量路 top-3:');
      vectorRanked.slice(0, 3).forEach((r, i) => {
        const c = byId.get(r.chunkId);
        console.log(`  #${i + 1} [${r.score.toFixed(4)}] ${c?.title} — ${c?.content.slice(0, 40)}`);
      });
      console.log('[debug] BM25 路 top-3:');
      ftsRanked.slice(0, 3).forEach((r, i) => {
        const c = byId.get(r.chunkId);
        console.log(`  #${i + 1} [${r.score.toFixed(4)}] ${c?.title} — ${c?.content.slice(0, 40)}`);
      });
    }

    // RRF 融合
    const fused = rrfFusion(vectorRanked, ftsRanked, rrfK);

    // 组装结果（补全 chunk 元数据）
    const results: SearchResult[] = [];
    for (const [chunkId, scores] of [...fused.entries()].sort((a, b) => b[1].rrf - a[1].rrf)) {
      const chunk = chunkById.get(chunkId);
      if (!chunk) continue;
      if (scores.rrf < (options.minScore ?? 0)) continue;
      results.push({
        chunkId: chunk.id,
        docId: chunk.docId,
        title: chunk.title,
        knowledgeBase: chunk.knowledgeBase,
        section: chunk.section,
        sectionPath: chunk.sectionPath,
        chunkIndex: chunk.chunkIndex,
        page: chunk.page,
        content: chunk.content,
        rawContent: chunk.rawContent ?? chunk.content,
        retrievalText: chunk.retrievalText ?? chunk.content,
        chunkType: chunk.chunkType,
        parentId: chunk.parentId,
        sectionId: chunk.sectionId,
        prevId: chunk.prevId,
        nextId: chunk.nextId,
        metadata: chunk.metadata,
        score: scores.rrf,
        vectorScore: scores.vectorScore,
        bm25Score: scores.bm25Score,
      });
      if (results.length >= topK * 2) break; // 多召回一点供 rerank 选择
    }

    // Rerank 重排（可选）：RRF 融合后，用 reranker 对 top 候选精细打分
    if (this.reranker && results.length > 1) {
      const reranked = await this.reranker.rerank(
        options.query,
        results.map((r) => r.content),
        topK * 2, // 多召回一点供后处理选择
      );
      const scoreByIndex = new Map(reranked.map((r) => [r.index, r.score]));
      const withRerank = results.map((r, i) => ({ ...r, score: scoreByIndex.get(i) ?? r.score }));
      withRerank.sort((a, b) => b.score - a.score);

      // 低分过滤用相对阈值：分数分布随问法变化剧烈，避免固定阈值误杀间接问法。
      const topScore = withRerank[0]?.score ?? 0;
      const processed = postProcess(withRerank, {
        minScore: Math.max(0.05, topScore * 0.2),
        maxTokens: options.maxContextTokens,
      });
      return processed.results;
    }

    return results.slice(0, topK);
  }

  private searchBm25Ranked(
    options: Pick<HybridSearchOptions, 'query' | 'knowledgeBase' | 'section'>,
    ftsTopK: number,
    chunkById: Map<string, ChunkMetadata | Pick<ChunkRecord, 'id' | 'knowledgeBase' | 'sectionPath'>>,
  ): { chunkId: string; score: number }[] {
    return this.store.searchFts(options.query, ftsTopK)
      .filter((r) => {
        const c = chunkById.get(r.chunkId);
        if (!c) return false;
        if (options.knowledgeBase && c.knowledgeBase !== options.knowledgeBase) return false;
        if (options.section) {
          const path = c.sectionPath ?? [];
          if (!path.some((s) => s.includes(options.section!) || options.section!.includes(s))) return false;
        }
        return true;
      })
      .map((r) => ({ chunkId: r.chunkId, score: r.score }));
  }
}

function mergeRankedLists(
  primary: { chunkId: string; score: number }[],
  secondary: { chunkId: string; score: number }[],
  limit: number,
): { chunkId: string; score: number }[] {
  const merged: { chunkId: string; score: number }[] = [];
  const seen = new Set<string>();
  const n = Math.max(primary.length, secondary.length);
  for (let i = 0; i < n && merged.length < limit; i++) {
    for (const list of [primary, secondary]) {
      const item = list[i];
      if (!item || seen.has(item.chunkId)) continue;
      seen.add(item.chunkId);
      merged.push(item);
      if (merged.length >= limit) break;
    }
  }
  return merged;
}
