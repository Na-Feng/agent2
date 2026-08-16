/**
 * 检索后处理管线测试：验证去重 / 相邻合并 / 低价值过滤 / token 控制。
 *
 * 运行：tsx test/run-postprocess-test.ts
 */

import { postProcess, estimateTokens } from '../src/search/postprocess';
import type { SearchResult } from '../src/search/search';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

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

async function main() {
  // ---- 用例 1：文档级去重（同 section + 内容高度重叠才去重） ----
  console.log('\n[用例1] 文档级去重（内容重叠）');
  {
    const results = [
      makeResult({ content: '故障代码 E1 表示温度传感器故障。请断电重启。', sectionPath: ['第四章 故障排查'], score: 0.9, chunkIndex: 0 }),
      makeResult({ content: '故障代码 E1 表示温度传感器故障。请断电重启。', sectionPath: ['第四章 故障排查'], score: 0.8, chunkIndex: 1 }), // 内容几乎一样
      makeResult({ content: '保修期 24 个月。', sectionPath: ['第五章 保修政策'], score: 0.7, chunkIndex: 2 }),
    ];
    const { results: out, stats } = postProcess(results, { minScore: 0.1 });
    check('内容重叠去重（3 → 2）', out.length === 2, `n=${out.length}`);
    check('保留高分（第一条）', out[0]?.score === 0.9, `s=${out[0]?.score}`);
    check('统计 deduped=1', stats.deduped === 1, `d=${stats.deduped}`);
  }

  // ---- 用例 2：语义去重（内容高度相似只留一） ----
  console.log('\n[用例2] 语义去重');
  {
    const text = '员工年假入职满一年享五天，满三年享十天，满十年享十五天。';
    const results = [
      makeResult({ content: text, score: 0.9, chunkIndex: 0, docId: 'doc_a' }),
      makeResult({ content: text, score: 0.85, chunkIndex: 1, docId: 'doc_a' }), // 同文档几乎一样
      makeResult({ content: text, score: 0.8, chunkIndex: 2, docId: 'doc_b' }), // 跨文档保留
    ];
    const { results: out, stats } = postProcess(results, { minScore: 0.1 });
    check('同文档语义去重（3 → 2）', out.length === 2, `n=${out.length}`);
    check('跨文档不误杀', out.some((r) => r.docId === 'doc_b'));
    check('统计 deduped=1', stats.deduped === 1, `d=${stats.deduped}`);
  }

  // ---- 用例 3：相邻合并 ----
  console.log('\n[用例3] 相邻 Chunk 合并');
  {
    const results = [
      makeResult({ content: '第一章 产品概述。X200 是一款智能温控器。', chunkIndex: 2, sectionPath: ['第一章 产品概述'], score: 0.9 }),
      makeResult({ content: '设备采用触控屏，支持 Wi-Fi。', chunkIndex: 3, sectionPath: ['第一章 产品概述'], score: 0.8 }),
      makeResult({ content: '保修期 24 个月。', chunkIndex: 5, sectionPath: ['第五章 保修政策'], score: 0.7 }), // 不相邻
    ];
    const { results: out, stats } = postProcess(results, { minScore: 0.1, maxMergeLength: 2000 });
    check('相邻合并（3 → 2）', out.length === 2, `n=${out.length}`);
    check('合并后内容含两段', out[0]?.content.includes('智能温控器') && out[0]?.content.includes('触控屏'));
    check('统计 merged=1', stats.merged === 1, `m=${stats.merged}`);
  }

  // ---- 用例 4：低价值过滤 ----
  console.log('\n[用例4] 低价值过滤');
  {
    const results = [
      makeResult({ content: '这是有效内容，包含关键信息。', score: 0.9 }),
      makeResult({ content: '太短了', score: 0.8 }), // < 20 字
      makeResult({ content: '第 3 页', score: 0.7 }), // 导航
      makeResult({ content: '无关内容', score: 0.1 }), // 分数低
    ];
    const { results: out, stats } = postProcess(results, { minScore: 0.2 });
    check('过滤后只剩 1 条', out.length === 1, `n=${out.length}, contents=${out.map((r) => r.content).join('|')}`);
    check('统计 filtered=3', stats.filtered === 3, `f=${stats.filtered}`);
  }

  // ---- 用例 5：token 控制 ----
  console.log('\n[用例5] token 预算截断');
  {
    const longText = '这是一个很长的段落，包含很多重复的内容用于测试截断效果。'.repeat(100); // ~3000 字
    const results = [
      makeResult({ content: longText, score: 0.9 }),
      makeResult({ content: '第二条较短内容。', score: 0.8 }),
    ];
    const { results: out, stats } = postProcess(results, { minScore: 0.1, maxTokens: 200 });
    const usedTokens = out.reduce((sum, r) => sum + estimateTokens(r.content), 0);
    check('截断后 token ≤ 预算', usedTokens <= 200, `used=${usedTokens}`);
    check('高分段保留', out.length >= 1);
    check('统计 truncated ≥ 1', stats.truncated >= 1, `t=${stats.truncated}`);
  }

  // ---- 用例 6：estimateTokens ----
  console.log('\n[用例6] token 估算');
  {
    check('中文 1.5 字/token', estimateTokens('你好世界') >= 2 && estimateTokens('你好世界') <= 3, `t=${estimateTokens('你好世界')}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
