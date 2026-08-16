/**
 * 问题类型分流测试：常识直接答 vs 知识库检索。
 *
 * 运行：tsx test/run-general-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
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
  if (!BASE || !KEY || !MODEL || !MS_KEY) {
    console.error('缺少环境变量');
    process.exit(1);
  }

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  async function ask(q: string): Promise<{ answer: string; searched: boolean }> {
    let answer = '';
    let searched = false;
    await agent.fastRag(q, {
      retrieve: async (query) => {
        searched = true;
        const results = await search.search({ query, topK: 5 });
        return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
      },
    }, (ev: AgentStreamEvent) => {
      if (ev.type === 'text_delta') answer += ev.delta;
      if (ev.type === 'tool_start') searched = true;
    });
    return { answer, searched };
  }

  // ---- 用例 1：1+1（常识，不检索） ----
  console.log('\n[用例1] 1+1 = ?');
  {
    const { answer, searched } = await ask('1+1等于多少？');
    console.log(`  [回答] ${answer.trim().slice(0, 100)}`);
    check('回答了 2', answer.includes('2'), `answer=${answer}`);
    check('未触发检索', !searched, `searched=${searched}`);
  }

  // ---- 用例 2：你好（闲聊，不检索） ----
  console.log('\n[用例2] 你好');
  {
    const { answer, searched } = await ask('你好');
    console.log(`  [回答] ${answer.trim().slice(0, 100)}`);
    check('正常回答', answer.length > 5);
    check('未触发检索', !searched);
  }

  // ---- 用例 3：知识库问题（检索） ----
  console.log('\n[用例3] X200 故障 E1（检索）');
  {
    const { answer, searched } = await ask('X200 故障代码 E1 是什么问题？');
    console.log(`  [回答] ${answer.trim().slice(0, 120)}`);
    check('触发检索', searched);
    check('回答含温度传感器', answer.includes('温度传感器'));
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
