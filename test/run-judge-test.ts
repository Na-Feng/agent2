/**
 * 模型裁决版 fastRag 测试。
 *
 * 场景：
 *   1. X200 故障 E1 → 检索 → 知识库回答（带引用）
 *   2. 1+1 → 规则短路直接答
 *   3. 济南（有历史：天气）→ 结合历史 + fetch_url → 查济南天气
 *   4. 地球到月球 → 检索不到 + 非实时 → 直接答（常识）
 *   5. 公司食堂菜谱 → 检索不到 → 拒答
 *
 * 运行：tsx test/run-judge-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { createFetchUrlTool } from '../src/tools/fetch-url';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import type { ChatMessage } from '../src/llm/types';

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
  registry.register(createFetchUrlTool());
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  const retrieve = async (q: string) => {
    const results = await search.search({ query: q, topK: 5 });
    return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
  };

  async function ask(q: string, history?: ChatMessage[]): Promise<{ answer: string; usedFetch: boolean }> {
    let answer = '';
    let usedFetch = false;
    await agent.fastRag(q, { retrieve }, (ev: AgentStreamEvent) => {
      if (ev.type === 'text_delta') answer += ev.delta;
      if (ev.type === 'tool_start' && ev.name === 'fetch_url') usedFetch = true;
    }, history);
    return { answer, usedFetch };
  }

  // ---- 用例 1：X200 故障 → 检索回答 ----
  console.log('\n[用例1] X200 故障 E1');
  {
    const { answer } = await ask('X200 故障代码 E1 是什么问题？');
    console.log(`  ${answer.slice(0, 80)}`);
    check('回答含温度传感器', answer.includes('温度传感器'));
  }

  // ---- 用例 2：1+1 → 短路 ----
  console.log('\n[用例2] 1+1');
  {
    const { answer } = await ask('1+1等于多少？');
    check('回答含 2', answer.includes('2'));
  }

  // ---- 用例 3：济南（有历史：天气）→ fetch_url ----
  console.log('\n[用例3] 济南（上文天气）');
  {
    const history: ChatMessage[] = [
      { role: 'user', content: '今天天气怎么样' },
      { role: 'assistant', content: '请问您想查询哪个城市的天气呢？' },
    ];
    const { answer, usedFetch } = await ask('济南', history);
    console.log(`  ${answer.slice(0, 80)}`);
    check('调了 fetch_url', usedFetch);
    check('回答济南天气', answer.includes('济南') && (answer.includes('°C') || answer.includes('℃') || answer.includes('天气')));
  }

  // ---- 用例 4：地球到月球 → 常识直接答 ----
  console.log('\n[用例4] 地球到月球');
  {
    const { answer } = await ask('地球到月球多远？');
    console.log(`  ${answer.slice(0, 60)}`);
    check('回答常识（公里/万）', answer.includes('公里') || answer.includes('万'));
  }

  // ---- 用例 5：公司食堂菜谱 → 检索不到 → 拒答 ----
  console.log('\n[用例5] 公司食堂菜谱');
  {
    const { answer } = await ask('公司食堂的菜谱是什么？');
    console.log(`  ${answer.slice(0, 60)}`);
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
