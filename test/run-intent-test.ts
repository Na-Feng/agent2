/**
 * 多类意图分流测试：Router classify + fastRag 按 intent 分流。
 *
 * 场景：
 *   1. X200 故障 E1 → kb → 检索回答
 *   2. 1+1 → general → 直接答
 *   3. 我在天津（有历史）→ followup → 结合历史回答
 *   4. 公司考勤 → Router 可能判 realtime，规则修正 → kb → 检索
 *   5. 我在考虑换设备 → 不应误判 followup（unknown → general 规则修正）
 *
 * 运行：tsx test/run-intent-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent, type AgentStreamEvent } from '../src/llm/agent';
import { createRouter, refineIntent, type Intent } from '../src/llm/router';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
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
  const routerProvider = createProvider({ baseUrl: 'https://api.siliconflow.cn/v1', apiKey: SF_KEY, protocol: 'openai-chat' });
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3-8B' });

  // ---- 用例 0：refineIntent 规则修正（单元） ----
  console.log('\n[用例0] refineIntent 规则修正');
  {
    check('realtime+考勤 → kb', refineIntent('realtime', '公司考勤时间几点？', true) === 'kb');
    check('followup 无历史 → general', refineIntent('followup', '我在天津', false) === 'general');
    check('realtime+天气 → realtime', refineIntent('realtime', '今天天气怎么样？', false) === 'realtime');
    check('unknown+知识库词 → kb', refineIntent('unknown', '报销制度是什么？', false) === 'kb');
    check('unknown 无信号 → general', refineIntent('unknown', '随便聊聊', false) === 'general');
  }

  const retrieve = async (q: string) => {
    const results = await search.search({ query: q, topK: 5 });
    return results.map((r) => ({ content: r.content, title: r.title, sectionPath: r.sectionPath, score: r.score }));
  };

  async function ask(q: string, history?: ChatMessage[]): Promise<{ answer: string; searched: boolean; intents: Intent[] }> {
    let answer = '';
    let searched = false;
    const intents: Intent[] = [];
    await agent.fastRag(q, {
      retrieve: async (query) => {
        searched = true;
        return retrieve(query);
      },
      router,
    }, (ev: AgentStreamEvent) => {
      if (ev.type === 'text_delta') answer += ev.delta;
      if (ev.type === 'tool_start' && ev.name === 'search_knowledge') searched = true;
      if (ev.type === 'tool_end' && ev.name === 'router') {
        try { intents.push((JSON.parse(ev.result) as { intent: Intent }).intent); } catch { /* 忽略 */ }
      }
    }, history);
    return { answer, searched, intents };
  }

  // ---- 用例 1：X200 故障 → kb → 检索 ----
  console.log('\n[用例1] X200 故障 E1 → kb');
  {
    const { answer, searched, intents } = await ask('X200 故障代码 E1 是什么问题？');
    console.log(`  intent=${intents.join(',')} 检索=${searched}`);
    check('intent 是 kb', intents[0] === 'kb', `intent=${intents[0]}`);
    check('触发检索', searched);
    check('回答含温度传感器', answer.includes('温度传感器'));
  }

  // ---- 用例 2：1+1 → general（规则短路，不调 Router） ----
  console.log('\n[用例2] 1+1 → general（规则短路）');
  {
    const { answer, searched, intents } = await ask('1+1等于多少？');
    console.log(`  intent=${intents.join(',')} 检索=${searched}`);
    check('未检索（短路）', !searched);
    check('回答含 2', answer.includes('2'));
  }

  // ---- 用例 3：我在天津（有历史）→ followup → 结合历史 ----
  console.log('\n[用例3] 我在天津（有历史）→ followup');
  {
    const history: ChatMessage[] = [
      { role: 'user', content: '今天天气怎么样？' },
      { role: 'assistant', content: '请问您在哪个城市？' },
    ];
    const { answer, searched, intents } = await ask('我在天津', history);
    console.log(`  intent=${intents.join(',')} 检索=${searched}`);
    console.log(`  回答: ${answer.slice(0, 80)}`);
    check('intent 是 followup', intents[0] === 'followup');
    check('未检索', !searched);
    check('结合历史回答', answer.length > 10);
  }

  // ---- 用例 4：公司考勤 → realtime 修正 kb → 检索 ----
  console.log('\n[用例4] 公司考勤 → kb（规则修正）');
  {
    const { answer, searched } = await ask('公司考勤时间几点？');
    console.log(`  检索=${searched} 回答: ${answer.slice(0, 60)}`);
    check('触发检索（修正为 kb）', searched);
  }

  // ---- 用例 5：我在考虑换设备 → 不误判 followup ----
  console.log('\n[用例5] 我在考虑换设备 → 不误判 followup');
  {
    const { intents } = await ask('我在考虑要不要换设备');
    console.log(`  intent=${intents.join(',')}`);
    check('intent 不是 followup', intents[0] !== 'followup');
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
