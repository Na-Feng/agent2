/**
 * 文档树构建器：Markdown / 文本 → DocumentTree (SectionNode[] → SemanticUnit[])
 *
 * 维护标题栈构建 sectionPath，并将每个章节切分为结构化、类型化的 SemanticUnit。
 */

import { randomUUID } from 'node:crypto';
import type { DocumentTree, SectionNode, SemanticUnit, ChunkType } from './types';

/** 按 Markdown 标题层级切分为 SectionNode 列表 */
export function buildDocumentTree(markdown: string, defaultTitle?: string, page: number | null = null): DocumentTree {
  const lines = markdown.split('\n');
  const headingStack: { level: number; text: string }[] = [];
  const sections: SectionNode[] = [];

  let currentHeading: string | null = null;
  let currentLevel = 0;
  let currentLines: string[] = [];

  const flushSection = () => {
    const rawContent = currentLines.join('\n').trim();
    if (rawContent || currentHeading !== null) {
      const sectionPath = headingStack.map((h) => h.text);
      const sectionId = `sec_${randomUUID().slice(0, 8)}`;
      const units = parseSemanticUnits(rawContent, sectionPath, page);
      sections.push({
        id: sectionId,
        heading: currentHeading,
        headingLevel: currentLevel,
        sectionPath,
        rawContent,
        units,
        page,
      });
    }
    currentLines = [];
  };

  for (const line of lines) {
    const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      flushSection();
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
      currentHeading = text;
      currentLevel = level;
    } else {
      currentLines.push(line);
    }
  }
  flushSection();

  return {
    title: defaultTitle ?? headingStack[0]?.text,
    sections,
  };
}

/**
 * 将章节内的原始文本切分为独立的 SemanticUnit（FAQ / Table / List / Code / Rule / Paragraph）
 */
export function parseSemanticUnits(rawContent: string, sectionPath: string[], page: number | null): SemanticUnit[] {
  if (!rawContent.trim()) return [];

  const rawBlocks = splitIntoRawBlocks(rawContent);
  const units: SemanticUnit[] = [];

  for (const block of rawBlocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;

    const unitType = identifyBlockType(trimmed);
    const unitId = `unit_${randomUUID().slice(0, 8)}`;
    const metadata = extractUnitMetadata(trimmed, unitType);

    units.push({
      id: unitId,
      type: unitType,
      rawContent: trimmed,
      sectionPath,
      page,
      metadata,
    });
  }

  return units;
}

/** 识别块的知识类型 */
export function identifyBlockType(block: string): ChunkType {
  // 1. 代码块
  if (block.startsWith('```') && block.endsWith('```')) {
    return 'code';
  }

  // 2. 表格
  if (isMarkdownTable(block)) {
    return 'table';
  }

  // 3. FAQ / 问答对
  if (isFaqBlock(block)) {
    return 'faq';
  }

  // 4. 规则 / 条款
  if (isRuleBlock(block)) {
    return 'rule';
  }

  // 5. 列表
  if (isListBlock(block)) {
    return 'list';
  }

  // 6. 普通段落
  return 'paragraph';
}

/** 将章节文本按语义边界（代码块、表格、空白行）切分为原始块 */
function splitIntoRawBlocks(content: string): string[] {
  const lines = content.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isCodeFence = line.trim().startsWith('```');

    if (isCodeFence) {
      if (inCodeBlock) {
        current.push(line);
        blocks.push(current.join('\n'));
        current = [];
        inCodeBlock = false;
      } else {
        if (current.length > 0) {
          blocks.push(current.join('\n'));
          current = [];
        }
        current.push(line);
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      current.push(line);
      continue;
    }

    // 检查是否遇到独立表格的开始
    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      if (current.length > 0) {
        blocks.push(current.join('\n'));
        current = [];
      }
      // 收集完整表格
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        current.push(lines[i]);
        i++;
      }
      i--; // 抵消 for loop 自增
      blocks.push(current.join('\n'));
      current = [];
      continue;
    }

    // 空行分割
    if (line.trim() === '') {
      if (current.length > 0) {
        blocks.push(current.join('\n'));
        current = [];
      }
    } else {
      current.push(line);
    }
  }

  if (current.length > 0) {
    blocks.push(current.join('\n'));
  }

  return blocks;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && /^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes('-');
}

export function isMarkdownTable(block: string): boolean {
  const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
  return (
    lines.length >= 2 &&
    lines[0].startsWith('|') &&
    isTableSeparatorLine(lines[1])
  );
}

export function isFaqBlock(block: string): boolean {
  // 匹配常见 QA 模式：
  // **问：** ... **答：** ...
  // 问：... \n 答：...
  // Q: ... \n A: ...
  // ### Q: ...
  const lower = block.trim();
  const hasQuestion = /(\*\*问[：:]\*\*|^问[：:]|^Q[0-9]*[：:]|^\*\*Q[0-9]*[：:]\*\*)/im.test(lower);
  const hasAnswer = /(\*\*答[：:]\*\*|^答[：:]|^A[0-9]*[：:]|^\*\*A[0-9]*[：:]\*\*)/im.test(lower);
  return hasQuestion && hasAnswer;
}

export function isRuleBlock(block: string): boolean {
  const firstLine = block.trim().split('\n')[0] ?? '';
  // 必须是短标题或者明确的独立条款行（避免把一大段连续无换行的普通正文误当成特殊条款块）
  const match = firstLine.match(/^(第[一二三四五六七八九十0-9]+[条款项]|条款\s*[0-9一二三四五六七八九十]+|[0-9]+(\.[0-9]+){1,3}\s+)/);
  if (!match) return false;
  return firstLine.length <= 80 || block.includes('\n');
}

export function isListBlock(block: string): boolean {
  const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  // 超过半数行是以 -, *, +, 1., 2. 开头
  const listItems = lines.filter((l) => /^([-*+]|\d+\.)\s+/.test(l));
  return listItems.length >= Math.ceil(lines.length * 0.6);
}

function extractUnitMetadata(block: string, type: ChunkType): Record<string, unknown> {
  const meta: Record<string, unknown> = { unitType: type };
  if (type === 'table') {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2) {
      const headers = lines[0].split('|').map((c) => c.trim()).filter(Boolean);
      meta.headers = headers;
      meta.rowCount = Math.max(0, lines.length - 2);
    }
  } else if (type === 'faq') {
    const qMatch = block.match(/(?:\*\*问[：:]\*\*|^问[：:]|^Q[0-9]*[：:]|^\*\*Q[0-9]*[：:]\*\*)([\s\S]*?)(?=(?:\*\*答[：:]\*\*|^答[：:]|^A[0-9]*[：:]|^\*\*A[0-9]*[：:]\*\*))/im);
    const aMatch = block.match(/(?:\*\*答[：:]\*\*|^答[：:]|^A[0-9]*[：:]|^\*\*A[0-9]*[：:]\*\*)\s*([\s\S]*)$/im);
    if (qMatch) meta.question = qMatch[1].trim();
    if (aMatch) meta.answer = aMatch[1].trim();
  } else if (type === 'rule') {
    const match = block.match(/^(第[一二三四五六七八九十0-9]+[条款项][^\n：:]{0,30}|条款\s*[0-9一二三四五六七八九十]+|[0-9]+(\.[0-9]+){1,3}[^\n]{0,30})/);
    meta.ruleTitle = match ? match[0].trim() : '';
  } else if (type === 'code') {
    const match = block.match(/^```([a-zA-Z0-9_-]*)/);
    if (match) meta.language = match[1] || 'text';
  } else if (type === 'list') {
    const lines = block.split('\n').map((l) => l.trim()).filter((l) => /^([-*+]|\d+\.)\s+/.test(l));
    meta.itemCount = lines.length;
  }
  return meta;
}
