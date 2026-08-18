/**
 * 专用知识单元切分策略：
 *   - Table: 结构化解析 + 行级键值对检索表示（列1=值1; 列2=值2）
 *   - List: 列表项保持完整 + 结构化检索表示
 *   - FAQ: 问答对原子化语义单元（Q&A 不拆分）
 *   - Rule: 条款编号 + 规则与例外完整保留
 *   - Code: 代码块语言与边界保留
 *   - Paragraph: 中文自适应句读切分（300~600 tokens 目标区间）
 */

import type { ChunkType, SemanticUnit } from './types';
import { estimateTokens, sliceByTokens } from '../tokens';

export interface ChunkOutputItem {
  type: ChunkType;
  rawContent: string;
  retrievalText: string;
  tokenCount: number;
  metadata: Record<string, unknown>;
}

export interface ChunkerOptions {
  targetTokens?: number; // 默认 400
  overlap?: number;      // 默认 0.1
}

/** 格式化章节前缀 */
export function formatSectionHeader(sectionPath: string[]): string {
  return sectionPath.length > 0 ? `# ${sectionPath.join(' > ')}\n\n` : '';
}

/** 针对单个 SemanticUnit 调用对应专用切分器 */
export function chunkSemanticUnit(unit: SemanticUnit, options: ChunkerOptions = {}): ChunkOutputItem[] {
  const targetTokens = options.targetTokens ?? 400;
  const overlap = options.overlap ?? 0.1;

  switch (unit.type) {
    case 'table':
      return chunkTableUnit(unit, targetTokens);
    case 'list':
      return chunkListUnit(unit, targetTokens);
    case 'faq':
      return chunkFaqUnit(unit, targetTokens);
    case 'rule':
      return chunkRuleUnit(unit, targetTokens);
    case 'code':
      return chunkCodeUnit(unit, targetTokens);
    case 'paragraph':
    default:
      return chunkParagraphUnit(unit, targetTokens, overlap);
  }
}

/** 表格专用切分器：生成行级键值表示（如 "型号=X1000; 故障率=0.01"） */
export function chunkTableUnit(unit: SemanticUnit, targetTokens: number): ChunkOutputItem[] {
  const lines = unit.rawContent.split('\n').map((l) => l.trim()).filter(Boolean);
  const headerPrefix = formatSectionHeader(unit.sectionPath);

  if (lines.length < 2) {
    // 降级为普通正文
    return [
      {
        type: 'table',
        rawContent: unit.rawContent,
        retrievalText: `${headerPrefix}${unit.rawContent}`,
        tokenCount: estimateTokens(unit.rawContent),
        metadata: { ...unit.metadata },
      },
    ];
  }

  const headerLine = lines[0];
  const sepLine = lines[1];
  const dataRows = lines.slice(2);
  const headers = headerLine.split('|').map((c) => c.trim()).filter(Boolean);

  // 解析单行为 key=value 描述
  const rowToKv = (row: string): string => {
    const cols = row.split('|').map((c) => c.trim()).filter(Boolean);
    const kvs: string[] = [];
    headers.forEach((h, i) => {
      if (cols[i] !== undefined && cols[i] !== '') {
        kvs.push(`${h}=${cols[i]}`);
      }
    });
    return kvs.join('; ');
  };

  // 短表（整块）：不超过 targetTokens * 2 时整表入库
  if (estimateTokens(unit.rawContent) <= targetTokens * 2 || dataRows.length <= 15) {
    const rowKvs = dataRows.map((r, i) => `行${i + 1}: ${rowToKv(r)}`);
    return [
      {
        type: 'table',
        rawContent: unit.rawContent,
        retrievalText: `${headerPrefix}${unit.rawContent}`,
        tokenCount: estimateTokens(unit.rawContent),
        metadata: { ...unit.metadata, headers, rowCount: dataRows.length, rowKvs },
      },
    ];
  }

  // 长表：按行组切分，每片重复表头
  const chunks: ChunkOutputItem[] = [];
  const tableHeaderBlock = `${headerLine}\n${sepLine}`;
  let currentRows: string[] = [];
  let startRowIdx = 0;

  for (let i = 0; i < dataRows.length; i++) {
    const row = dataRows[i];
    const testContent = `${tableHeaderBlock}\n${[...currentRows, row].join('\n')}`;

    if (estimateTokens(testContent) > targetTokens && currentRows.length > 0) {
      const rawChunk = `${tableHeaderBlock}\n${currentRows.join('\n')}`;
      const rowKvs = currentRows.map((r, idx) => `行${startRowIdx + idx + 1}: ${rowToKv(r)}`);

      chunks.push({
        type: 'table',
        rawContent: rawChunk,
        retrievalText: `${headerPrefix}${rawChunk}`,
        tokenCount: estimateTokens(rawChunk),
        metadata: {
          ...unit.metadata,
          headers,
          rowStart: startRowIdx + 1,
          rowEnd: startRowIdx + currentRows.length,
          rowKvs,
          isSplitTable: true,
        },
      });

      startRowIdx = i;
      currentRows = [row];
    } else {
      currentRows.push(row);
    }
  }

  if (currentRows.length > 0) {
    const rawChunk = `${tableHeaderBlock}\n${currentRows.join('\n')}`;
    const rowKvs = currentRows.map((r, idx) => `行${startRowIdx + idx + 1}: ${rowToKv(r)}`);

    chunks.push({
      type: 'table',
      rawContent: rawChunk,
      retrievalText: `${headerPrefix}${rawChunk}`,
      tokenCount: estimateTokens(rawChunk),
      metadata: {
        ...unit.metadata,
        headers,
        rowStart: startRowIdx + 1,
        rowEnd: startRowIdx + currentRows.length,
        rowKvs,
        isSplitTable: true,
      },
    });
  }

  return chunks;
}

/** 列表专用切分器：保持列表项原子完整性 */
export function chunkListUnit(unit: SemanticUnit, targetTokens: number): ChunkOutputItem[] {
  const lines = unit.rawContent.split('\n').filter((l) => l.trim());
  const headerPrefix = formatSectionHeader(unit.sectionPath);

  // 短列表直接成块
  if (estimateTokens(unit.rawContent) <= targetTokens * 1.5) {
    const cleanItems = lines
      .map((l) => l.replace(/^([-*+]|\d+\.)\s+/, '').trim())
      .filter(Boolean);
    const summary = `[列表清单: ${unit.sectionPath.slice(-1)[0] ?? '清单'}]\n包含项: ${cleanItems.join('; ')}\n\n`;

    return [
      {
        type: 'list',
        rawContent: unit.rawContent,
        retrievalText: `${headerPrefix}${summary}${unit.rawContent}`,
        tokenCount: estimateTokens(unit.rawContent),
        metadata: { ...unit.metadata, itemCount: lines.length },
      },
    ];
  }

  // 长列表按列表项聚合
  const chunks: ChunkOutputItem[] = [];
  let currentLines: string[] = [];

  for (const line of lines) {
    const testContent = [...currentLines, line].join('\n');
    if (estimateTokens(testContent) > targetTokens && currentLines.length > 0) {
      const rawChunk = currentLines.join('\n');
      const cleanItems = currentLines
        .map((l) => l.replace(/^([-*+]|\d+\.)\s+/, '').trim())
        .filter(Boolean);
      const summary = `[列表清单: ${unit.sectionPath.slice(-1)[0] ?? '清单'}]\n包含项: ${cleanItems.join('; ')}\n\n`;

      chunks.push({
        type: 'list',
        rawContent: rawChunk,
        retrievalText: `${headerPrefix}${summary}${rawChunk}`,
        tokenCount: estimateTokens(rawChunk),
        metadata: { ...unit.metadata, itemCount: currentLines.length, isSplitList: true },
      });
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    const rawChunk = currentLines.join('\n');
    const cleanItems = currentLines
      .map((l) => l.replace(/^([-*+]|\d+\.)\s+/, '').trim())
      .filter(Boolean);
    const summary = `[列表清单: ${unit.sectionPath.slice(-1)[0] ?? '清单'}]\n包含项: ${cleanItems.join('; ')}\n\n`;

    chunks.push({
      type: 'list',
      rawContent: rawChunk,
      retrievalText: `${headerPrefix}${summary}${rawChunk}`,
      tokenCount: estimateTokens(rawChunk),
      metadata: { ...unit.metadata, itemCount: currentLines.length, isSplitList: true },
    });
  }

  return chunks;
}

/** FAQ 专用切分器：Q&A 作为原子单元 */
export function chunkFaqUnit(unit: SemanticUnit, targetTokens: number): ChunkOutputItem[] {
  const headerPrefix = formatSectionHeader(unit.sectionPath);
  const q = (unit.metadata?.question as string) || '';
  const a = (unit.metadata?.answer as string) || '';

  // 普通 QA：直接作为完整知识单元
  if (estimateTokens(unit.rawContent) <= targetTokens * 2 || !a) {
    const faqPrefix = q ? `[常见问答/FAQ]\n问题: ${q}\n答案: ${a}\n\n` : `[常见问答/FAQ]\n\n`;
    return [
      {
        type: 'faq',
        rawContent: unit.rawContent,
        retrievalText: `${headerPrefix}${faqPrefix}${unit.rawContent}`,
        tokenCount: estimateTokens(unit.rawContent),
        metadata: { ...unit.metadata, question: q, answer: a },
      },
    ];
  }

  // 超长答案 QA：按句子切分答案，每片保留问题前缀
  const answerParagraphs = chunkTextBySentences(a, targetTokens);
  return answerParagraphs.map((ansSlice, i) => {
    const rawChunk = `**问：** ${q}\n**答：** ${ansSlice}`;
    const faqPrefix = `[常见问答/FAQ] 问题: ${q}\n答案: ${ansSlice}\n\n`;
    return {
      type: 'faq',
      rawContent: rawChunk,
      retrievalText: `${headerPrefix}${faqPrefix}${rawChunk}`,
      tokenCount: estimateTokens(rawChunk),
      metadata: { ...unit.metadata, question: q, sliceIndex: i },
    };
  });
}

/** 规则 / 条款切分器：保持条款编号、条件与惩罚/例外完整 */
export function chunkRuleUnit(unit: SemanticUnit, targetTokens: number): ChunkOutputItem[] {
  const headerPrefix = formatSectionHeader(unit.sectionPath);
  const ruleTitle = (unit.metadata?.ruleTitle as string) || '';

  if (estimateTokens(unit.rawContent) <= targetTokens * 2) {
    const rulePrefix = ruleTitle ? `[制度规则/条款] ${ruleTitle}\n\n` : `[制度规则/条款]\n\n`;
    return [
      {
        type: 'rule',
        rawContent: unit.rawContent,
        retrievalText: `${headerPrefix}${rulePrefix}${unit.rawContent}`,
        tokenCount: estimateTokens(unit.rawContent),
        metadata: { ...unit.metadata, ruleTitle },
      },
    ];
  }

  // 超长规则：按自然段/条款项切分
  const slices = chunkTextBySentences(unit.rawContent, targetTokens);
  return slices.map((slice, i) => {
    const rulePrefix = ruleTitle ? `[制度规则/条款] ${ruleTitle} (第${i + 1}部分)\n\n` : `[制度规则/条款]\n\n`;
    return {
      type: 'rule',
      rawContent: slice,
      retrievalText: `${headerPrefix}${rulePrefix}${slice}`,
      tokenCount: estimateTokens(slice),
      metadata: { ...unit.metadata, ruleTitle, sliceIndex: i },
    };
  });
}

/** 代码块专用切分器 */
export function chunkCodeUnit(unit: SemanticUnit, targetTokens: number): ChunkOutputItem[] {
  const headerPrefix = formatSectionHeader(unit.sectionPath);
  const lang = (unit.metadata?.language as string) || 'code';

  if (estimateTokens(unit.rawContent) <= targetTokens * 2) {
    const codePrefix = `[代码块: ${lang}]\n\n`;
    return [
      {
        type: 'code',
        rawContent: unit.rawContent,
        retrievalText: `${headerPrefix}${codePrefix}${unit.rawContent}`,
        tokenCount: estimateTokens(unit.rawContent),
        metadata: { ...unit.metadata, language: lang },
      },
    ];
  }

  // 超长代码按行切分
  const lines = unit.rawContent.split('\n');
  const codeLines = lines.slice(1, -1);
  const chunks: ChunkOutputItem[] = [];
  let current: string[] = [];

  for (const line of codeLines) {
    const test = current.join('\n') + '\n' + line;
    if (estimateTokens(test) > targetTokens && current.length > 0) {
      const rawChunk = `\`\`\`${lang}\n${current.join('\n')}\n\`\`\``;
      chunks.push({
        type: 'code',
        rawContent: rawChunk,
        retrievalText: `${headerPrefix}[代码块: ${lang}]\n${rawChunk}`,
        tokenCount: estimateTokens(rawChunk),
        metadata: { ...unit.metadata, language: lang, isSplitCode: true },
      });
      current = [line];
    } else {
      current.push(line);
    }
  }

  if (current.length > 0) {
    const rawChunk = `\`\`\`${lang}\n${current.join('\n')}\n\`\`\``;
    chunks.push({
      type: 'code',
      rawContent: rawChunk,
      retrievalText: `${headerPrefix}[代码块: ${lang}]\n${rawChunk}`,
      tokenCount: estimateTokens(rawChunk),
      metadata: { ...unit.metadata, language: lang, isSplitCode: true },
    });
  }

  return chunks;
}

/** 普通正文段落切分器：中文自适应句读切分 */
export function chunkParagraphUnit(unit: SemanticUnit, targetTokens: number, overlap = 0.1): ChunkOutputItem[] {
  const headerPrefix = formatSectionHeader(unit.sectionPath);
  const text = unit.rawContent.trim();

  if (estimateTokens(text) <= targetTokens * 1.5) {
    return [
      {
        type: 'paragraph',
        rawContent: text,
        retrievalText: `${headerPrefix}${text}`,
        tokenCount: estimateTokens(text),
        metadata: { ...unit.metadata },
      },
    ];
  }

  const slices = chunkTextBySentences(text, targetTokens, overlap);
  return slices.map((slice) => ({
    type: 'paragraph',
    rawContent: slice,
    retrievalText: `${headerPrefix}${slice}`,
    tokenCount: estimateTokens(slice),
    metadata: { ...unit.metadata },
  }));
}

/** 文本按句切分（中英文标点为边界，无句读文本硬切兜底） */
export function chunkTextBySentences(text: string, targetTokens: number, overlap = 0.1): string[] {
  const sentences = text
    .split(/(?<=[。！？；，、.!?;:])/)
    .flatMap((s) => {
      const t = s.trim();
      if (!t) return [];
      if (estimateTokens(t) <= targetTokens) return [t];

      // 超过 targetTokens 的长句：按逗号/标点或 token 递归切分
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

  const chunks: string[] = [];
  let current = '';

  for (const sent of sentences) {
    if (estimateTokens(current + sent) > targetTokens && current) {
      chunks.push(current.trim());
      const keepLen = Math.floor(current.length * overlap);
      current = current.slice(-keepLen) + sent;
    } else {
      current += sent;
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks.length > 0 ? chunks : [text];
}
