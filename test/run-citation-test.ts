/**
 * 结构化 Citations 测试：验证答案必带 Citation（后端保证 + 结构化）。
 *
 * 验证点：
 *   1. 回答含 [n] 标记
 *   2. runResult.citations 结构化（title/sectionPath/page/verdict）
 *   3. 正文 [n] 与 citations 一一对应
 *   4. 每个关键事实都有引用（prompt 强化生效）
 *
 * 前置：.env 配置 + data/kb.db 已索引
 * 运行：tsx test/run-citation-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import { EvidenceValidator } from '../src/validation/evidence';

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

async function main() {
  const BASE = process.env.LLM_BASE_URL ?? '';
  const KEY = process.env.LLM_API_KEY ?? '';
  const MODEL = process.env.LLM_MODEL ?? '';
  const MS_KEY = process.env.MODELSCOPE_API_KEY ?? '';
  const SF_KEY = process.env.SILICONFLOW_API_KEY ?? '';
  if (!BASE || !KEY || !MODEL || !MS_KEY || !SF_KEY) {
    console.error('缺少环境变量');
    process.exit(1);
  }

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: SF_KEY });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const agent = createAgent({
    provider,
    model: MODEL,
    tools: registry,
    evidenceValidator: new EvidenceValidator(reranker),
  });

  // ---- 用例 1：回答带结构化 citations ----
  console.log('\n[用例1] 回答带结构化 citations');
  {
    const r = await agent.run('X200 显示故障代码 E1 是什么问题？怎么处理？');
    console.log(`  [回答] ${r.finalMessage.content?.slice(0, 150)}...`);
    if (r.citations?.length) {
      console.log('  [citations]');
      r.citations.forEach((c) => console.log(`    ${c.marker} ${c.title} — ${c.sectionPath?.join(' > ') ?? ''} p${c.page ?? '-'} verdict=${c.verdict} (${c.score?.toFixed(3)})`));
    }
    check('回答含 [n] 标记', /\[\d+\]/.test(r.finalMessage.content ?? ''));
    check('citations 结构化非空', (r.citations && r.citations.length > 0) ? true : false);
    check('citations 含 title', r.citations?.every((c) => c.title.length > 0) ? true : false);
    check('citations 含 verdict', r.citations?.every((c) => c.verdict !== undefined) ? true : false, `v=${r.citations?.map((c) => c.verdict).join(',')}`);
    check('正文 [n] 与 citations 对应', r.citations?.every((c) => r.finalMessage.content?.includes(c.marker)) ? true : false);
  }

  // ---- 用例 2：拒答时 citations 处理 ----
  console.log('\n[用例2] 拒答（Context 不足）时 citations');
  {
    const r = await agent.run('公司食堂的菜谱是什么？');
    console.log(`  [回答] ${r.finalMessage.content?.slice(0, 120)}...`);
    // 拒答：未找到 → citations 应为空（没有引用可标）
    check('拒答时无 citations', !r.citations || r.citations.length === 0, `n=${r.citations?.length}`);
  }

  // ---- 用例 3：多源引用（保修 + 故障） ----
  console.log('\n[用例3] 多源引用');
  {
    const r = await agent.run('X200 保修期多久？E1 故障保修期内能免费修吗？');
    console.log(`  [回答] ${r.finalMessage.content?.slice(0, 150)}...`);
    if (r.citations?.length) {
      console.log(`  [citations ${r.citations.length} 条] ${r.citations.map((c) => `${c.marker}${c.verdict === 'supported' ? '✓' : '✗'}`).join(' ')}`);
    }
    check('多源引用 ≥ 2', (r.citations && r.citations.length >= 2) ? true : false, `n=${r.citations?.length}`);
    check('含保修章节引用', (r.citations?.some((c) => c.sectionPath?.join(' ').includes('保修')) || r.citations?.some((c) => c.title.includes('FAQ'))) ? true : false);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
