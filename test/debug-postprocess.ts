/**
 * Debug postprocess 用例 3：相邻合并。
 */

import { postProcess } from '../src/search/postprocess';
import type { SearchResult } from '../src/search/search';

function makeResult(partial: Partial<SearchResult> & { content: string }): SearchResult {
  return {
    chunkId: partial.chunkId ?? `chunk_${Math.random().toString(36).slice(2, 8)}`,
    docId: partial.docId ?? 'doc_1',
    title: partial.title ?? '测试文档',
    knowledgeBase: partial.knowledgeBase ?? '测试库',
    section: partial.section ?? null,
    sectionPath: partial.sectionPath ?? null,
    chunkIndex: partial.chunkIndex ?? 0,
    page: partial.page ?? null,
    content: partial.content,
    score: partial.score ?? 0.5,
  };
}

const results = [
  makeResult({ content: '第一章 产品概述。X200 是一款智能温控器。', chunkIndex: 2, sectionPath: ['第一章 产品概述'], score: 0.9 }),
  makeResult({ content: '设备采用触控屏，支持 Wi-Fi。', chunkIndex: 3, sectionPath: ['第一章 产品概述'], score: 0.8 }),
  makeResult({ content: '保修期 24 个月。', chunkIndex: 5, sectionPath: ['第五章 保修政策'], score: 0.7 }),
];

console.log('[debug] 输入:');
results.forEach((r, i) => console.log(`  #${i} idx=${r.chunkIndex} score=${r.score} path=${r.sectionPath?.join('>')} content="${r.content}"`));

const out = postProcess(results, { minScore: 0.1, maxMergeLength: 2000 });
console.log('\n[debug] 输出:');
out.results.forEach((r, i) => console.log(`  #${i} idx=${r.chunkIndex} score=${r.score.toFixed(3)} content="${r.content.slice(0, 40)}"`));
console.log('\n[debug] stats:', JSON.stringify(out.stats));
