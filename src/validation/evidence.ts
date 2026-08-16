/**
 * 引用验证器（Post-hoc Evidence Validation）。
 *
 * 模型回答里会带结构化引用标记 [1] [2]，对应检索到的片段。
 * 本模块用 Reranker 逐条验证："回答中的引用内容 ↔ 片段内容" 的相关性，
 * 判断引用是否真的被证据支持。
 *
 * verdict 三档（阈值可配）：
 *   supported   —— 强相关（分数高），引用可信
 *   partial     —— 中等相关，部分支持，需谨慎
 *   unsupported —— 低相关，引用存疑（可能是幻觉）
 *
 * 前端可据此渲染：绿 ✓ / 黄 ⚠️ / 红 ✗
 */

import type { Reranker } from '../search/reranker';

export type Verdict = 'supported' | 'partial' | 'unsupported';

export interface Citation {
  /** 引用标记，如 "[1]" */
  marker: string;
  /** 引用的片段内容（用于验证） */
  evidenceText: string;
  /** 片段元数据（展示用） */
  title?: string;
  section?: string | null;
  sectionPath?: string[] | null;
  page?: number | null;
}

export interface CitationVerdict {
  marker: string;
  verdict: Verdict;
  /** Reranker 相关性分数 0~1 */
  score: number;
  title?: string;
  section?: string | null;
  sectionPath?: string[] | null;
  page?: number | null;
}

export interface EvidenceValidatorConfig {
  supportedThreshold?: number; // 默认 0.5
  partialThreshold?: number; // 默认 0.2
}

export class EvidenceValidator {
  private supportedThreshold: number;
  private partialThreshold: number;

  constructor(
    private reranker: Reranker,
    config: EvidenceValidatorConfig = {},
  ) {
    this.supportedThreshold = config.supportedThreshold ?? 0.5;
    this.partialThreshold = config.partialThreshold ?? 0.2;
  }

  /**
   * 验证回答中的引用。
   * @param answer 模型回答（含 [1] [2] 标记）
   * @param citations 检索结果映射（marker → citation）
   */
  async validate(answer: string, citations: Citation[]): Promise<CitationVerdict[]> {
    if (!citations.length) return [];

    // 逐条验证：把"回答中引用标记附近的句子"作为 query，片段作为 doc
    const verdicts: CitationVerdict[] = [];
    for (const c of citations) {
      // 提取回答中该引用附近的上下文（引用所在句），作为验证 query
      const context = extractCitationContext(answer, c.marker);
      if (!context) {
        verdicts.push({ marker: c.marker, verdict: 'unsupported', score: 0, ...metaOf(c) });
        continue;
      }
      // 用 Reranker 判断：回答片段 ↔ 证据片段 的相关性
      const reranked = await this.reranker.rerank(context, [c.evidenceText], 1);
      const score = reranked[0]?.score ?? 0;
      verdicts.push({
        marker: c.marker,
        verdict: score >= this.supportedThreshold ? 'supported' : score >= this.partialThreshold ? 'partial' : 'unsupported',
        score,
        ...metaOf(c),
      });
    }
    return verdicts;
  }
}

/** 提取回答中引用标记所在句子（作为验证上下文） */
function extractCitationContext(answer: string, marker: string): string | null {
  // 找到标记位置
  const idx = answer.indexOf(marker);
  if (idx === -1) return null;
  // 取标记前后各 ~100 字符（一个句子的近似范围）
  const start = Math.max(0, idx - 100);
  const end = Math.min(answer.length, idx + marker.length + 100);
  const context = answer.slice(start, end);
  // 按句子边界截取，避免半句
  return context.trim();
}

function metaOf(c: Citation) {
  return { title: c.title, section: c.section, sectionPath: c.sectionPath, page: c.page };
}
