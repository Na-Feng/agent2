/**
 * 多轮记忆集成测试：验证 agent 带上会话历史后能记住上文。
 *
 * 场景：先问"X200 故障代码 E1"，再追问"那怎么处理？"——应能记住上文。
 *
 * 运行：tsx test/run-memory-test.ts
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
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  async function ask(q: string, history?: ChatMessage[]): Promise<string> {
    let answer = '';
    await agent.runStream(q, (ev: AgentStreamEvent) => {
      if (ev.type === 'text_delta') answer += ev.delta;
    }, history);
    return answer;
  }

  // ---- 用例 1：无历史（第一问） ----
  console.log('\n[用例1] 第一问（无历史）');
  const ans1 = await ask('X200 故障代码 E1 是什么问题？');
  console.log(`  [答1] ${ans1.trim().slice(0, 120)}`);
  check('回答 E1 含义', ans1.includes('温度传感器'));

  // 构造历史（模拟会话存储的回放）
  const history: ChatMessage[] = [
    { role: 'user', content: 'X200 故障代码 E1 是什么问题？' },
    { role: 'assistant', content: ans1 },
  ];

  // ---- 用例 2：带历史追问（应记住上文） ----
  console.log('\n[用例2] 追问"那怎么处理？"（带历史）');
  const ans2 = await ask('那怎么处理？', history);
  console.log(`  [答2] ${ans2.trim().slice(0, 150)}`);
  check('记住上文（提到 E1/传感器）', /E1|传感器|故障/.test(ans2), `answer=${ans2.slice(0, 80)}`);
  check('给出处理方法', /断电|重启|更换|处理/.test(ans2), `answer=${ans2.slice(0, 80)}`);

  store.close();
  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
