/**
 * Embedding 适配器：魔搭社区 Qwen3-Embedding-8B。
 *
 * OpenAI 兼容接口（/v1/embeddings），返回 4096 维向量。
 * 支持批量、自动重试（限流/5xx）、超时。
 */

const DIM = 4096;

export interface Embedder {
  readonly dim: number;
  /** 批量生成向量（输入可能超长时自动分批） */
  embed(inputs: string[]): Promise<Float32Array[]>;
}

export interface ModelScopeEmbedderConfig {
  apiKey: string;
  baseUrl?: string; // 默认 https://api-inference.modelscope.cn/v1
  model?: string; // 默认 Qwen/Qwen3-Embedding-8B
  batchSize?: number; // 默认 16
  maxRetries?: number; // 默认 3
  timeoutMs?: number; // 默认 60000
}

export function createModelScopeEmbedder(config: ModelScopeEmbedderConfig): Embedder {
  const baseUrl = (config.baseUrl ?? 'https://api-inference.modelscope.cn/v1').replace(/\/+$/, '');
  const model = config.model ?? 'Qwen/Qwen3-Embedding-8B';
  const batchSize = config.batchSize ?? 16;
  const maxRetries = config.maxRetries ?? 3;
  const timeoutMs = config.timeoutMs ?? 60_000;

  // query 缓存：同一文本只调一次 API（评估跑多轮时节省大量额度）
  const cache = new Map<string, Float32Array>();
  const cacheLimit = 5000;

  async function embedBatch(batch: string[]): Promise<Float32Array[]> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const resp = await fetch(`${baseUrl}/embeddings`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify({ model, input: batch, encoding_format: 'float' }),
            signal: controller.signal,
          });
          if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw new Error(`embedding HTTP ${resp.status}: ${text.slice(0, 200)}`);
          }
          const data = (await resp.json()) as {
            data?: { embedding: number[] }[];
            error?: { message?: string };
          };
          if (data.error) throw new Error(`embedding error: ${data.error.message}`);
          if (!data.data?.length) throw new Error('embedding 响应缺少 data');
          // 保证返回顺序与输入一致
          const byIndex = new Map(data.data.map((d, i) => [i, d.embedding]));
          return batch.map((_, i) => {
            const vec = byIndex.get(i);
            if (!vec) throw new Error(`embedding 响应缺第 ${i} 条`);
            if (vec.length !== DIM) throw new Error(`向量维度异常: ${vec.length} != ${DIM}`);
            return Float32Array.from(vec);
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < maxRetries - 1) {
          const backoff = 500 * 2 ** attempt; // 500ms, 1s, 2s
          await new Promise((r) => setTimeout(r, backoff));
        }
      }
    }
    throw lastErr ?? new Error('embedding 失败');
  }

  async function embed(inputs: string[]): Promise<Float32Array[]> {
    const results: Float32Array[] = [];
    const uncached: string[] = [];
    const uncachedIdx: number[] = [];

    // 查缓存
    inputs.forEach((text, i) => {
      const hit = cache.get(text);
      if (hit) {
        results[i] = hit;
      } else {
        uncached.push(text);
        uncachedIdx.push(i);
      }
    });

    // 只调未缓存的
    if (uncached.length) {
      for (let i = 0; i < uncached.length; i += batchSize) {
        const batch = uncached.slice(i, i + batchSize);
        const vecs = await embedBatch(batch);
        vecs.forEach((v, j) => {
          const origIdx = uncachedIdx[i + j];
          results[origIdx] = v;
          // 写入缓存
          if (cache.size < cacheLimit) {
            cache.set(uncached[i + j], v);
          }
        });
      }
    }

    return results;
  }

  return { dim: DIM, embed };
}
