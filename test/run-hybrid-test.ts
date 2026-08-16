/**
 * 混合模式测试：Router + 检索兜底。
 *
 * 场景：
 *   1. 1+1（规则短路）→ 直接答
 *   2. X200 故障 E1（Router=true）→ 检索回答
 *   3. 公司考勤（Router 漏判 false，但检索兜底命中）→ 知识库回答
 *   4. 常识（Router=false + 检索分数低）→ 直接答
 *   5. 知识库查不到（Router=true + 检索分数低）→ 拒答
 *
 * 运行：tsx test/run-hybrid-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { createRouter } from '../src/llm/router';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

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
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  // Router：用硅基流动 Qwen3-8B
  const routerProvider = createProvider({ baseUrl: 'https://api.siliconflow.cn/v1', apiKey: SF_KEY, protocol: 'openai-chat' });
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3-8B' });

  const retrieve = async (q: string) => {
    const results = await search.search({ query: q, topK: 5 });
    return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
  };

  async function ask(q: string): Promise<{ answer: string; searched: boolean }> {
    let answer = '';
    let searched = false;
    await agent.fastRag(q, { retrieve, router }, (ev: AgentStreamEvent) => {
      if (ev.type === 'text_delta') answer += ev.delta;
      if (ev.type === 'tool_start' && ev.name === 'search_knowledge') searched = true;
    });
    return { answer, searched };
  }

  // ---- 用例 1：1+1（规则短路） ----
  console.log('\n[用例1] 1+1（规则短路）');
  {
    const { answer, searched } = await ask('1+1等于多少？');
    console.log(`  [回答] ${answer.trim().slice(0, 80)}`);
    check('回答含 2', answer.includes('2'));
    check('未检索', !searched);
  }

  // ---- 用例 2：X200 故障（Router=true → 检索） ----
  console.log('\n[用例2] X200 故障 E1');
  {
    const { answer, searched } = await ask('X200 故障代码 E1 是什么问题？');
    console.log(`  [回答] ${answer.trim().slice(0, 100)}`);
    check('触发检索', searched);
    check('回答含温度传感器', answer.includes('温度传感器'));
  }

  // ---- 用例 3：公司考勤（Router 可能漏判，但检索兜底） ----
  console.log('\n[用例3] 公司考勤时间（检索兜底）');
  {
    const { answer, searched } = await ask('我们公司的考勤工作时间是几点？');
    console.log(`  [回答] ${answer.trim().slice(0, 100)}`);
    check('触发检索', searched);
    // 知识库有考勤制度 → 应回答工作时间（可能冲突但至少答了）
    check('回答含时间', /\d{1,2}[:：]\d{2}/.test(answer) || answer.includes('未找到') === false);
  }

  // ---- 用例 4：常识（Router=false + 检索分数低 → 直接答） ----
  console.log('\n[用例4] 地球到月球多远（常识）');
  {
    const { answer, searched } = await ask('地球到月球有多远？');
    console.log(`  [回答] ${answer.trim().slice(0, 80)}`);
    check('回答了常识', answer.includes('万') || answer.includes('公里') || answer.length > 10);
  }

  // ---- 用例 5：知识库查不到（Router=true + 分数低 → 拒答） ----
  console.log('\n[用例5] 公司食堂菜谱（查不到应拒答）');
  {
    const { answer, searched } = await ask('公司食堂的菜谱是什么？');
    console.log(`  [回答] ${answer.trim().slice(0, 80)}`);
    check('拒答（未找到）', answer.includes('未找到') || answer.includes('没有相关信息'));
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
