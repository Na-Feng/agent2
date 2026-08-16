/**
 * Contextual Retrieval（Anthropic 语境增强）：入库时用 LLM 给每个 chunk 生成
 * 一句"该片段在文档中讲什么"的定位语境，拼进 chunk 后再 embedding。
 *
 * 动机：切片脱离全文语境后，embedding 缺少主题锚点（如一张参数表切片
 * 本身不含"保修政策"这类词，问法换一种就检不中）。官方数据 top-20 检索
 * 失败率可降 35-67%。
 *
 * 设计：
 *   - 批量请求（默认 8 块/批，JSON 数组输出），控制 LLM 调用次数
 *   - 每批超时（默认 30s）或输出解析失败 → 该批降级为 null（不拼语境，退回标题头）
 *   - 有确定性兜底语境：文档标题 + 章节路径已在标题头里，null 即"保持现状"
 *   - 只做语境前缀，不改变原内容（hash 去重不受影响——hash 在此之前已算）
 */

import type { ChatProvider } from '../llm/provider';

export interface ContextualInputChunk {
  content: string;
  sectionPath?: string[] | null;
}

export interface Contextualizer {
  /**
   * 为 chunks 逐块生成语境句。返回与输入等长的数组；
   * 生成失败的块为 null（调用方跳过该块的语境拼接）。
   */
  contextualize(chunks: ContextualInputChunk[], docTitle: string): Promise<(string | null)[]>;
}

export interface LLMContextualizerConfig {
  provider: ChatProvider;
  model: string;
  /** 每批块数（一次 LLM 调用处理多少块），默认 8 */
  batchSize?: number;
  /** 单批超时 ms，默认 30000 */
  timeoutMs?: number;
  /** 每块喂给 LLM 的内容截断（字符），默认 600 */
  maxChunkChars?: number;
  maxTokens?: number;
}

/** 单批的 LLM prompt（JSON 数组输出，批内失败可整批降级） */
function buildBatchPrompt(docTitle: string, batch: ContextualInputChunk[], maxChunkChars: number): string {
  const items = batch
    .map((c, i) => {
      const section = c.sectionPath?.length ? `（章节：${c.sectionPath.join(' > ')}）` : '';
      return `【片段${i + 1}】${section}\n${c.content.slice(0, maxChunkChars)}`;
    })
    .join('\n\n');
  return `你正在为 RAG 检索系统做"语境增强"。给定文档标题和若干内容片段，为每个片段写一句简短的定位语境。

要求：
- 每条 20~50 个汉字，说明该片段"讲什么主题、用在什么场景"，包含核心关键词（便于语义检索匹配）
- 提炼定位，不要复述片段内容
- 严格输出 JSON 数组（不要 markdown 代码块、不要解释），与片段编号一一对应

文档标题：《${docTitle}》

${items}

输出 JSON 数组：`;
}

/**
 * 从 LLM 输出提取语境数组（容忍 ```json 包裹、前后杂文、对象元素）。
 * 实测网关常见变体：[{"片段1":"..."}]（对象数组）——取对象内的字符串值按位还原。
 * 返回 null 表示完全无法解析；数组内元素可为 null（该位生成失败）。
 */
export function parseContextArray(text: string, expectedLength?: number): (string | null)[] | null {
  const trimmed = text.trim().replace(/```(?:json)?/g, '');
  const start = trimmed.indexOf('[');
  const end = trimmed.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const normalize = (x: unknown): string | null => {
    if (typeof x === 'string') return x.trim() || null;
    if (x && typeof x === 'object') {
      const vals = Object.values(x as Record<string, unknown>).filter((v): v is string => typeof v === 'string');
      return vals.length ? vals[0].trim() : null;
    }
    return null;
  };
  const out = parsed.map(normalize);
  if (expectedLength !== undefined) {
    // 数量不齐：按位保留已有的，缺的补 null（部分成功好过整批丢弃）
    while (out.length < expectedLength) out.push(null);
    return out.slice(0, expectedLength);
  }
  return out.some((x) => x !== null) ? out : null;
}

/** 把语境行拼进 chunk：标题头之后插入，无标题头则前置 */
export function attachContext(content: string, context: string | null | undefined): string {
  if (!context) return content;
  const ctxLine = `（语境：${context}）`;
  if (content.startsWith('# ')) {
    const brk = content.indexOf('\n\n');
    if (brk > 0) {
      return `${content.slice(0, brk)}\n${ctxLine}${content.slice(brk)}`;
    }
  }
  return `${ctxLine}\n\n${content}`;
}

export function createLLMContextualizer(config: LLMContextualizerConfig): Contextualizer {
  const { provider, model, batchSize = 8, timeoutMs = 30_000, maxChunkChars = 600, maxTokens } = config;

  async function contextualizeBatch(docTitle: string, batch: ContextualInputChunk[]): Promise<(string | null)[]> {
    try {
      const result = await Promise.race([
        provider.chat({
          model,
          messages: [{ role: 'user', content: buildBatchPrompt(docTitle, batch, maxChunkChars) }],
          temperature: 0.2,
          maxTokens: maxTokens ?? 2000,
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`contextualize 批次超时 ${timeoutMs}ms`)), timeoutMs)),
      ]);
      const text = result.message.content ?? '';
      const arr = parseContextArray(text, batch.length);
      if (!arr) return batch.map(() => null);
      return arr;
    } catch {
      // 单批失败降级：不拼语境（标题头兜底），不阻塞入库
      return batch.map(() => null);
    }
  }

  return {
    async contextualize(chunks, docTitle) {
      const out: (string | null)[] = chunks.map(() => null);
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize);
        const ctxs = await contextualizeBatch(docTitle, batch);
        ctxs.forEach((c, j) => (out[i + j] = c));
      }
      return out;
    },
  };
}
