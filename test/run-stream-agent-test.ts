/**
 * 真流式 agent 测试：验证 runStream 逐步 emit 事件。
 *
 * 运行：tsx test/run-stream-agent-test.ts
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
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]));
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  console.log('\n[用例] 真流式事件序列');
  const events: AgentStreamEvent[] = [];
  await agent.runStream('X200 故障代码 E1 怎么处理？', (ev) => {
    events.push(ev);
    if (ev.type === 'text_delta') process.stdout.write(ev.delta);
    if (ev.type === 'tool_start') console.log(`\n[tool_start] ${ev.name}(${ev.arguments})`);
    if (ev.type === 'tool_end') console.log(`[tool_end] ${ev.name} ok=${ev.ok}`);
  });

  console.log('\n\n[事件统计]');
  const textDeltas = events.filter((e) => e.type === 'text_delta');
  const toolStarts = events.filter((e) => e.type === 'tool_start');
  const toolEnds = events.filter((e) => e.type === 'tool_end');
  const citations = events.filter((e) => e.type === 'citations');
  const completes = events.filter((e) => e.type === 'complete');

  check('有 text_delta（真流式）', textDeltas.length > 0, `n=${textDeltas.length}`);
  check('text_delta 是分片（>1 片）', textDeltas.length > 1, `n=${textDeltas.length}`);
  check('有 tool_start', toolStarts.length >= 1, `n=${toolStarts.length}`);
  check('tool_start/end 配对', toolStarts.length === toolEnds.length);
  check('有 citations 事件', citations.length >= 1);
  check('有 complete 事件', completes.length === 1);
  check('回答非空', textDeltas.reduce((s, e) => s + (e.type === 'text_delta' ? e.delta : ''), '').length > 0);

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
