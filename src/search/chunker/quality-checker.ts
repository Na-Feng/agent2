/**
 * Chunk 质量检查器（Chunk Quality Checker）：
 *   入库前对 KnowledgeChunk 进行确定性规则校验与诊断，包括：
 *   - 空内容或纯不可见字符
 *   - 半句话结尾（悬空逗号、冒号、未闭合括号等）
 *   - 表格残缺（缺少表头或分隔线）
 *   - 列表截断
 *   - 异常 Token 长度（过短碎片 / 超长巨块）
 *   - 文档内重复 Chunk
 */

import type { KnowledgeChunk, ChunkQualityReport, ChunkQualityIssue } from './types';

export function checkChunkQuality(chunks: KnowledgeChunk[]): ChunkQualityReport {
  const issues: ChunkQualityIssue[] = [];
  const warnings: string[] = [];
  const contentSet = new Map<string, number>(); // rawContent -> chunkIndex

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const raw = chunk.rawContent.trim();

    // 1. 空内容检查
    if (!raw) {
      issues.push({
        type: 'empty_content',
        severity: 'error',
        message: `Chunk #${i} 内容为空或仅含空白字符`,
        chunkIndex: i,
        chunkId: chunk.id,
      });
      continue;
    }

    // 2. 异常 Token 长度
    if (chunk.tokenCount < 5 && chunk.type !== 'code' && chunk.type !== 'faq') {
      issues.push({
        type: 'abnormal_tokens',
        severity: 'warning',
        message: `Chunk #${i} 长度过短（仅 ${chunk.tokenCount} tokens / ${raw.length} 字），可能为碎片文本`,
        chunkIndex: i,
        chunkId: chunk.id,
      });
    } else if (chunk.tokenCount > 1200) {
      issues.push({
        type: 'abnormal_tokens',
        severity: 'warning',
        message: `Chunk #${i} 长度超标（${chunk.tokenCount} tokens），可能导致检索粒度粗糙`,
        chunkIndex: i,
        chunkId: chunk.id,
      });
    }

    // 3. 半句话结尾（悬空符号）检查
    if (chunk.type === 'paragraph') {
      const hangingPunctuation = /[，、：:(\[（【《]$/;
      if (hangingPunctuation.test(raw)) {
        issues.push({
          type: 'truncated_sentence',
          severity: 'warning',
          message: `Chunk #${i} 以悬空标点符号（${raw.slice(-1)}）结尾，疑似句子被中途截断`,
          chunkIndex: i,
          chunkId: chunk.id,
        });
      }
    }

    // 4. 表格结构完整性检查
    if (chunk.type === 'table') {
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      if (lines.length < 2 || !lines[0].startsWith('|')) {
        issues.push({
          type: 'broken_table',
          severity: 'warning',
          message: `Chunk #${i} 表格格式不完整，缺少表头或数据行`,
          chunkIndex: i,
          chunkId: chunk.id,
        });
      }
    }

    // 5. 列表截断检查
    if (chunk.type === 'list') {
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      const isListItem = (l: string) => /^([-*+]|\d+\.)\s*/.test(l);
      if (lines.length === 0 || !lines.some(isListItem)) {
        issues.push({
          type: 'broken_list',
          severity: 'warning',
          message: `Chunk #${i} 标记为列表但未包含有效列表项语法`,
          chunkIndex: i,
          chunkId: chunk.id,
        });
      }
    }

    // 6. 重复 Chunk 检查
    if (contentSet.has(raw)) {
      const prevIdx = contentSet.get(raw);
      issues.push({
        type: 'duplicate',
        severity: 'warning',
        message: `Chunk #${i} 与 Chunk #${prevIdx} 内容完全重复`,
        chunkIndex: i,
        chunkId: chunk.id,
      });
    } else {
      contentSet.set(raw, i);
    }
  }

  // 汇总 warnings
  for (const issue of issues) {
    if (issue.severity === 'warning') {
      warnings.push(`[质量告警] ${issue.message}`);
    } else if (issue.severity === 'error') {
      warnings.push(`[质量异常] ${issue.message}`);
    }
  }

  const hasError = issues.some((iss) => iss.severity === 'error');
  return {
    valid: !hasError,
    issues,
    warnings,
    totalChunks: chunks.length,
  };
}
