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
  /** 入库内容（短章节=整章节+标题头；长章节=切片+标题头） */
  content: string;
}

/** 按 Markdown 标题层级切块：块 = 标题 + 其下内容，维护标题栈生成 section_path */
export function splitByMarkdownHeadings(markdown: string): {
  heading: string | null;
  headingLevel: number;
  sectionPath: string[] | null;
  content: string;
}[] {
  const lines = markdown.split('\n');
  // 标题层级栈：如 ["第三章 财务制度", "3.2 差旅报销", "3.2.1 报销材料"]
  const headingStack: { level: number; text: string }[] = [];
  const sections: {
    heading: string | null;
    headingLevel: number;
    sectionPath: string[] | null;
    content: string[];
  }[] = [];
  let current: {
    heading: string | null;
    headingLevel: number;
    sectionPath: string[] | null;
    content: string[];
  } = { heading: null, headingLevel: 0, sectionPath: null, content: [] };

  for (const line of lines) {
    const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      // 提交当前 section
      if (current.content.length > 0 || current.heading !== null) {
        sections.push(current);
      }
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      // 维护标题栈：弹出所有 >= 当前级别的标题（同级或更深级替换）
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
      current = {
        heading: text,
        headingLevel: level,
        sectionPath: headingStack.map((h) => h.text),
        content: [],
      };
    } else {
      current.content.push(line);
    }
  }
  if (current.content.length > 0 || current.heading !== null) {
    sections.push(current);
  }

  return sections
    .map((s) => {
      const text = s.content.join('\n').trim();
      if (!text) return { heading: s.heading, headingLevel: s.headingLevel, sectionPath: s.sectionPath, content: '' };
      return { heading: s.heading, headingLevel: s.headingLevel, sectionPath: s.sectionPath, content: text };
    })
    .filter((c) => c.content);
}

/** 中文自适应切分：文本 → chunk 列表（token 计量 + 表格感知 + 短段落合并 + 硬切兜底） */
export function splitIntoChunks(
  text: string,
  targetTokens = 400,
  overlap = 0.1,
): ChunkInput[] {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks: ChunkInput[] = [];
  // 短段落累积缓冲：代码行、列表项等短段直接切会产生大量碎片块（实测 1 万字文档切出 113 块中位 82 字），
  // 相邻短段合并到接近 targetTokens 再成块，embedding 语义更完整
  let carry = '';
  const flushCarry = () => {
    if (carry.trim()) chunks.push({ section: null, page: null, content: carry.trim() });
    carry = '';
  };

  for (const para of paragraphs) {
    // markdown 表格块：原子处理——短表整块；长表按行组切，每片重复表头（行级检索）
    if (isMarkdownTable(para)) {
      flushCarry();
      chunks.push(...splitTable(para, targetTokens));
      continue;
    }
    if (estimateTokens(para) <= targetTokens) {
      if (carry && estimateTokens(`${carry}\n\n${para}`) <= targetTokens) {
        carry += `\n\n${para}`;
      } else {
        flushCarry();
        carry = para;
      }
      continue;
    }
    // 长段落：按句切（中英文句读都是边界）
    flushCarry();
    const sentences = para
      .split(/(?<=[。！？；，、.!?;:])/)
      .flatMap((s) => {
        const t = s.trim();
        if (!t) return [];
        // 硬切兜底：无任何句读的文本（英文授权声明、乱码等）按 targetTokens 强切，不再产生巨型块
        const pieces: string[] = [];
        let rest = t;
        while (estimateTokens(rest) > targetTokens) {
          const [piece, remain] = sliceByTokens(rest, targetTokens);
          pieces.push(piece);
          rest = remain;
        }
        if (rest) pieces.push(rest);
        return pieces;
      });
    let current = '';
    for (const sent of sentences) {
      if (estimateTokens(current + sent) > targetTokens && current) {
        chunks.push({ section: null, page: null, content: current.trim() });
        // 10% 重叠：保留上一 chunk 末尾一部分
        const keepLen = Math.floor(current.length * overlap);
        current = current.slice(-keepLen) + sent;
      } else {
        current += sent;
      }
    }
    if (current.trim()) chunks.push({ section: null, page: null, content: current.trim() });
  }
  flushCarry();
  return chunks;
}

/** markdown 表格块判定：首行以 | 开头，第二行是 |---|---| 分隔行 */
function isMarkdownTable(para: string): boolean {
  const lines = para.split('\n').map((l) => l.trim());
  return (
    lines.length >= 2 &&
    lines[0].startsWith('|') &&
    /^\|?[\s:|-]+\|?$/.test(lines[1]) &&
    lines[1].includes('-')
  );
}

/** 长表按行组切分：每组带表头（列名），保证每个 chunk 独立可读、行可检 */
function splitTable(para: string, targetTokens: number): ChunkInput[] {
  const lines = para.split('\n');
  const header = `${lines[0]}\n${lines[1]}`; // 表头 + 分隔行
  const rows = lines.slice(2);
  if (estimateTokens(para) <= targetTokens * 2) {
    return [{ section: null, page: null, content: para }];
  }
  const chunks: ChunkInput[] = [];
  let current = header;
  for (const row of rows) {
    if (estimateTokens(current + row) > targetTokens && current !== header) {
      chunks.push({ section: null, page: null, content: current });
      current = header; // 每片重复表头
    }
    current += `\n${row}`;
  }
  if (current !== header) chunks.push({ section: null, page: null, content: current });
  return chunks;
}

/**
 * 单个 section → chunk 列表。
 * 短章节整块（含标题路径头）；长章节二次切片，每片都带标题路径头（embedding 不丢章节语境）。
 */
function sectionToChunks(
  sec: { heading: string | null; sectionPath: string[] | null; content: string },
  page: number | null,
  targetTokens: number,
  overlap: number,
): ChunkInput[] {
  const header = sec.sectionPath?.length ? `# ${sec.sectionPath.join(' > ')}\n\n` : '';
  const full = header + sec.content;
  const base = { section: sec.heading, sectionPath: sec.sectionPath, page };
  if (estimateTokens(full) <= targetTokens * 2) {
    return [{ ...base, content: full }];
  }
  return splitIntoChunks(sec.content, targetTokens, overlap).map((s) => ({
    ...base,
    content: header + s.content,
  }));
}

/** 完整索引流程：markdown → 标题切块 → 长章节二次切片（每片带标题头，token 计量） */
export function chunkMarkdown(markdown: string, targetTokens = 400, overlap = 0.1): ChunkInput[] {
  return splitByMarkdownHeadings(markdown).flatMap((sec) => sectionToChunks(sec, null, targetTokens, overlap));
}

/**
 * 格式感知切分：按文档来源格式选择切分策略。
 *   - markdown/text → 标题切分（章节作为 section）
 *   - pdf → 按页切（页码作为 page 元数据，不做假章节；标题若存在仍保留）
 *   - excel → 占位（后续实现，按 sheet/行切）
 */
export function chunkByFormat(
  parsed: { markdown: string; format: DocumentFormat; pageCount: number | null },
  targetTokens = 400,
  overlap = 0.1,
): ChunkInput[] {
  const cleaned = preprocessMarkdown(parsed.markdown);
  switch (parsed.format) {
    case 'pdf':
      return chunkPdf(cleaned, parsed.pageCount, targetTokens, overlap);
    case 'excel':
      return chunkExcel(cleaned, targetTokens);
    case 'markdown':
    case 'text':
    default:
      return chunkMarkdown(cleaned, targetTokens, overlap);
  }
}

/**
 * 入库前清洗：去掉对检索是噪声的源文档格式残留。
 *   - CRLF 归一（Gutenberg 等文本 \r\n 会让段落切分失效）
 *   - YAML frontmatter（Hugo/Jekyll/静态站文档的 --- title --- 头）
 *   - HTML 注释（评审标记、frontmatter 备份块等）
 */
function preprocessMarkdown(md: string): string {
  return md
    .replace(/\r\n/g, '\n')
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<img\s[^>]*>/gi, '')
    .trim();
}

/**
 * PDF 切分：每页是一个语义单元，页内再按段落/句子切。
 * 页码作为 page 元数据（引用"第 3 页"），不当作 section（避免假章节）。
 */
function chunkPdf(markdown: string, pageCount: number | null, targetTokens = 400, overlap = 0.1): ChunkInput[] {
  // 解析"## 第 N 页"标记（lightweight pdfjs 输出格式）
  // 用 split 按页标记切，比正则 lookahead 可靠
  const parts = markdown.split(/^## 第 (\d+) 页\n\n/m);
  const pageBlocks: { page: number; content: string }[] = [];
  // split 结果：["", "1", "第1页内容", "2", "第2页内容", ...]
  for (let i = 1; i < parts.length; i += 2) {
    const pageNum = Number(parts[i]);
    const content = (parts[i + 1] ?? '').trim();
    if (content) pageBlocks.push({ page: pageNum, content });
  }
  // 若没有页码标记（外部输入的 pdf markdown），整篇算一页
  if (!pageBlocks.length) {
    pageBlocks.push({ page: 1, content: markdown.trim() });
  }

  const chunks: ChunkInput[] = [];
  for (const block of pageBlocks) {
    // 页内先尝试标题切分（保留页内真实章节 + 章节路径），再走统一的 section→chunk
    const sections = splitByMarkdownHeadings(block.content);
    for (const sec of sections) {
      chunks.push(...sectionToChunks(sec, block.page, targetTokens, overlap));
    }
  }
  return chunks;
}

/**
 * Excel 切分：走 markdown 路径（表格感知：短表整块、长表按行组切 + 每片带表头）。
 * 源头（xlsx → markdown 表格）由解析器负责。
 */
function chunkExcel(markdown: string, targetTokens = 400): ChunkInput[] {
  return chunkMarkdown(markdown, targetTokens, 0);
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
   * 索引一篇文档（切分 → 去重/版本判定 → 批量 embedding → 入库）。
   *
   * 生命周期策略：
   *   - 内容 hash 相同（任意标题）→ 跳过索引，返回已有文档（deduped: true）
   *   - 同 title + knowledge_base 但内容不同 → 原地替换（docId 不变，version +1）
   *   - 否则新文档（version 1）
   */
  async indexDocument(input: DocumentInput): Promise<IndexDocumentResult> {
    // 0. 内容指纹去重（解析层不稳定时 hash 可能不同——按解析后的 markdown 算）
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

    // 1. 结构切分（按来源格式分派）
    const chunks = chunkByFormat(
      { markdown: input.content, format: input.format ?? 'markdown', pageCount: input.pageCount ?? null },
    );

    // 2. 空内容护栏：切分后无有效块 → 拒绝入库（避免空文档污染检索）
    const warnings: string[] = [];
    if (!chunks.length) {
      throw new Error('解析后无有效内容（文档为空或仅含不可见字符），已拒绝入库');
    }
    const avgLen = Math.round(chunks.reduce((a, c) => a + c.content.length, 0) / chunks.length);
    if (avgLen < 20) {
      warnings.push(`平均块长仅 ${avgLen} 字，解析质量可能异常，建议人工核对`);
    }
    if (chunks.length === 1 && chunks[0].content.length > 8000) {
      warnings.push('整篇仅 1 块且超长（无标题结构），检索精度受限，建议结构化源文档');
    }

    // 3. 语境增强（可选）：LLM 给每块生成主题定位，拼进内容再 embedding。
    //    失败/超块数上限自动降级（保持标题头），不阻塞入库；hash 已在前面算过，去重不受影响
    let contextualized = 0;
    if (this.opts.contextualizer && chunks.length <= (this.opts.maxContextualizeChunks ?? 500)) {
      const contexts = await this.opts.contextualizer.contextualize(
        chunks.map((c) => ({ content: c.content, sectionPath: c.sectionPath })),
        input.title,
      );
      contextualized = contexts.filter(Boolean).length;
      chunks.forEach((c, i) => {
        c.content = attachContext(c.content, contexts[i]);
      });
      if (contextualized < chunks.length) {
        warnings.push(`语境增强部分降级：${chunks.length - contextualized}/${chunks.length} 块未生成语境（LLM 失败或超时）`);
      }
    } else if (this.opts.contextualizer) {
      warnings.push(`块数 ${chunks.length} 超过语境增强上限，已跳过增强`);
    }

    // 4. 批量 embedding —— 每块自带标题路径头（+语境），章节语境不丢失
    const embeddings = await this.embedder.embed(chunks.map((c) => c.content));

    // 4. 版本判定：同 title + knowledge_base → 原地替换
    const existingByTitle = this.store.findDocumentByTitle(input.title, input.knowledgeBase);
    const now = new Date().toISOString();
    let docId: string;
    let version: number;
    let replaced = false;
    if (existingByTitle) {
      docId = existingByTitle.id; // docId 稳定，外部引用（会话引用/收藏）不失效
      version = existingByTitle.version + 1;
      replaced = true;
    } else {
      docId = input.id ?? `doc_${randomUUID().slice(0, 8)}`;
      version = 1;
    }

    // 5. 组装记录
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
      embedding: embeddings[i],
    }));

    // 6. 入库（事务）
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

    return { docId, chunkCount: records.length, version, deduped: false, replaced, warnings, avgChunkLength: avgLen, contextualizedChunks: contextualized };
  }

  /** 重建：删除数据库文件（调用方需重新创建 store 实例后重新 index） */
  async rebuild(): Promise<void> {
    const fs = await import('node:fs');
    if (fs.existsSync(this.store.filePath)) {
      fs.rmSync(this.store.filePath, { force: true });
      fs.rmSync(this.store.filePath + '-wal', { force: true });
      fs.rmSync(this.store.filePath + '-shm', { force: true });
    }
  }
}

/** indexDocument 结果：含去重/版本信息与质量告警 */
export interface IndexDocumentResult {
  docId: string;
  chunkCount: number;
  version: number;
  /** 内容已存在，跳过索引 */
  deduped: boolean;
  /** 同名文档被替换（version +1，docId 不变） */
  replaced?: boolean;
  /** 平均块长（字符） */
  avgChunkLength?: number;
  /** 成功生成语境的块数（未配置 contextualizer 时为 0） */
  contextualizedChunks?: number;
  /** 入库质量告警（不阻塞入库） */
  warnings: string[];
}
