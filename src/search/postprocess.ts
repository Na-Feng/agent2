/**
 * 检索后处理管线：Rerank 之后的四步精修。
 *
 * 目标：把 Rerank 结果从"一堆候选"变成"给 LLM 的高质量上下文"。
 *
 *   Rerank 结果
 *     │
 *     ▼
 *   ① 去重 —— 文档级（同 section_path 重叠）+ 语义级（内容相似）
 *     ▼
 *   ② 相邻 Chunk 合并 —— 同文档、索引相邻、合并后不超限 → 合并成完整上下文
 *     ▼
 *   ③ 低价值过滤 —— 分数阈值、过短、导航/页眉
 *     ▼
 *   ④ Token 控制 —— 按预算截断，保高分砍低分
 *     ▼
 *   返回给 LLM
 */

import type { SearchResult } from './search';
import { estimateTokens } from './tokens';

export { estimateTokens };

export interface PostProcessOptions {
  /** Rerank 分数阈值（低于丢弃），默认 0.2 */
  minScore?: number;
  /** 最低内容长度（字符，低于丢弃），默认 20 */
  minLength?: number;
  /** 相邻合并的最大合并后长度（字符），默认 800 */
  maxMergeLength?: number;
  /** Token 预算（估算，中文约 1.5 字/token），默认 2000 */
  maxTokens?: number;
  /** 语义去重相似度阈值，默认 0.95 */
  semanticDedupThreshold?: number;
}

export interface PostProcessedResult {
  results: SearchResult[];
  /** 调试统计 */
  stats: {
    input: number;
    deduped: number;
    merged: number;
    filtered: number;
    truncated: number;
    final: number;
  };
}

/**
 * 四步后处理管线。
 * @param results Rerank 后的候选（已按分数降序）
 * @param options 可配置项
 */
export function postProcess(results: SearchResult[], options: PostProcessOptions = {}): PostProcessedResult {
  const {
    minScore = 0.2,
    minLength = 5, // 只杀极短碎片（<5 字），不误伤有价值短句
    maxMergeLength = 800,
    maxTokens = 2000,
    semanticDedupThreshold = 0.95,
  } = options;

  let work = [...results];
  const stats = { input: work.length, deduped: 0, merged: 0, filtered: 0, truncated: 0, final: 0 };

  // ---- ① 去重 ----
  // 文档级：同一文档、同 section_path、且内容高度重叠（2-gram 相似）→ 保留高分
  // （仅凭 section 相同不去重——相邻 chunk 可能讲不同子话题，该留作合并）
  const seen = new Map<string, SearchResult>(); // docId|sectionPath -> 保留的
  work = work.filter((r) => {
    if (r.sectionPath?.length) {
      const key = `${r.docId}|${r.sectionPath.join('>')}`;
      const prev = seen.get(key);
      if (prev && similarity(prev.content, r.content) > semanticDedupThreshold) {
        stats.deduped++;
        return false;
      }
      seen.set(key, r);
    }
    return true;
  });

  // 语义级：同一文档内内容高度相似（2-gram Jaccard > 阈值）→ 保留高分
  // 只在同 docId 内去重（跨文档相似可能是不同文档的独立引用，不该杀）
  const kept: SearchResult[] = [];
  for (const r of work) {
    const dup = kept.some((k) => k.docId === r.docId && similarity(k.content, r.content) > semanticDedupThreshold);
    if (dup) {
      stats.deduped++;
      continue;
    }
    kept.push(r);
  }
  work = kept;

  // ---- ② Parent / Section / Neighbor 上下文合并与扩展 ----
  // 优先级：Parent (同一语义单元) > Section (同一章节主题) > Neighbor (物理相邻且同文档)
  // 合并后不超 maxMergeLength，保留完整 rawContent 供引用
  const mergedList: SearchResult[] = [];
  for (const r of work) {
    const last = mergedList[mergedList.length - 1];
    if (last && last.docId === r.docId && last.chunkIndex !== undefined && last.chunkIndex >= 0) {
      const isSameParent = Boolean(last.parentId && r.parentId && last.parentId === r.parentId);
      const isSameSection = Boolean(
        (last.sectionId && r.sectionId && last.sectionId === r.sectionId) ||
        (last.sectionPath?.length && r.sectionPath?.length && last.sectionPath.join('>') === r.sectionPath.join('>')),
      );
      const isAdjacent = r.chunkIndex === last.chunkIndex + 1;

      // 只要满足 Parent 同属、Section 同属或物理相邻任一条件，且属于同一上下文主题
      if (isSameParent || (isSameSection && (isAdjacent || Math.abs(r.chunkIndex - last.chunkIndex) <= 2)) || isAdjacent) {
        const mergedContent = `${last.content}\n\n${r.content}`;
        const mergedRawContent = `${last.rawContent ?? last.content}\n\n${r.rawContent ?? r.content}`;

        if (estimateTokens(mergedContent) <= maxMergeLength) {
          last.content = mergedContent;
          last.rawContent = mergedRawContent;
          last.chunkIndex = -1; // 已合并
          last.sectionPath = last.sectionPath ?? r.sectionPath;
          last.score = Math.max(last.score, r.score);
          stats.merged++;
          continue;
        }
      }
    }
    mergedList.push({ ...r });
  }
  work = mergedList;

  // ---- ③ 低价值过滤 ----
  work = work.filter((r) => {
    // 分数阈值
    if (r.score < minScore) {
      stats.filtered++;
      return false;
    }
    // 长度过滤
    if (r.content.length < minLength) {
      stats.filtered++;
      return false;
    }
    // 导航/页眉：纯"第 N 页"、无实义
    if (/^(第\s*\d+\s*页|目录|Contents|page\s*\d+)$/i.test(r.content.trim())) {
      stats.filtered++;
      return false;
    }
    return true;
  });

  // ---- ④ Token 控制 ----
  const final: SearchResult[] = [];
  let usedTokens = 0;
  for (const r of work) {
    const t = estimateTokens(r.content);
    if (usedTokens + t > maxTokens) {
      // 超预算：只保留开头一部分（保高分片段的核心内容）
      const remaining = maxTokens - usedTokens;
      if (remaining > 50) {
        const chars = Math.floor(remaining * 1.5);
        final.push({ ...r, content: r.content.slice(0, chars) + '…' });
        stats.truncated++;
      }
      break;
    }
    final.push(r);
    usedTokens += t;
  }

  stats.final = final.length;
  return { results: final, stats };
}

/** 简单字符重叠相似度（Jaccard 近似，够用于去重判定） */
function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const setA = new Set(chunks(a));
  const setB = new Set(chunks(b));
  let inter = 0;
  for (const c of setA) if (setB.has(c)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** 2-gram 切分（中文去重用字符级更准） */
function chunks(s: string): string[] {
  const res: string[] = [];
  for (let i = 0; i < s.length - 1; i++) res.push(s.slice(i, i + 2));
  return res;
}
