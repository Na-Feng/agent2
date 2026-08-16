/**
 * Rerank 适配器：硅基流动 /v1/rerank（BAAI/bge-reranker-v2-m3）。
 *
 * 混合检索的第三段：RRF 融合 → rerank 重排 → top-k。
 * Rerank 模型对"query 与文档的相关性"做精细打分，能显著提升排序质量，
 * 尤其解决向量/BM25 融合后"语义相关但排序不准"的问题。
 *
 * 请求格式（硅基流动，OpenAI 兼容）：
 *   POST /v1/rerank
 *   { "model": "BAAI/bge-reranker-v2-m3", "query": "...", "documents": [...], "top_n": 4 }
 * 响应：{ "results": [{ "index": 0, "relevance_score": 0.98 }] }
 */

export interface Reranker {
  /** 对 query + documents 重排，返回原始索引顺序（按相关度降序） */
  rerank(query: string, documents: string[], topN?: number): Promise<{ index: number; score: number }[]>;
}

export interface SiliconFlowRerankerConfig {
  apiKey: string;
  baseUrl?: string; // 默认 https://api.siliconflow.cn/v1
  model?: string; // 默认 BAAI/bge-reranker-v2-m3
  maxRetries?: number;
  timeoutMs?: number;
}

export function createSiliconFlowReranker(config: SiliconFlowRerankerConfig): Reranker {
  const baseUrl = (config.baseUrl ?? 'https://api.siliconflow.cn/v1').replace(/\/+$/, '');
  const model = config.model ?? 'BAAI/bge-reranker-v2-m3';
  const maxRetries = config.maxRetries ?? 3;
  const timeoutMs = config.timeoutMs ?? 60_000;

  async function rerank(query: string, documents: string[], topN?: number): Promise<{ index: number; score: number }[]> {
    if (!documents.length) return [];
    const body: Record<string, unknown> = {
      model,
      query,
      documents,
      return_documents: false, // 不需要重复内容，省 token
    };
    if (topN !== undefined) body.top_n = topN;

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const resp = await fetch(`${baseUrl}/rerank`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw new Error(`rerank HTTP ${resp.status}: ${text.slice(0, 200)}`);
          }
          const data = (await resp.json()) as {
            results?: { index: number; relevance_score: number }[];
            error?: { message?: string };
          };
          if (data.error) throw new Error(`rerank error: ${data.error.message}`);
          if (!data.results) throw new Error('rerank 响应缺少 results');
          return data.results.map((r) => ({ index: r.index, score: r.relevance_score }));
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < maxRetries - 1) {
          const backoff = 500 * 2 ** attempt;
          await new Promise((r) => setTimeout(r, backoff));
        }
      }
    }
    throw lastErr ?? new Error('rerank 失败');
  }

  return { rerank };
}
