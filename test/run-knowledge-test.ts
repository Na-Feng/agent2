/**
 * agent + search_knowledge 端到端测试：验证知识库问答闭环。
 *
 * 场景：
 *   1. 单轮检索：直接问知识库内容（故障代码）
 *   2. 多轮检索：复合问题需要跨章节多次检索（保修 + 故障）
 *   3. 跨库检索：模型自己决定查哪个库（员工制度）
 *   4. 引用溯源：回答包含来源（标题/章节）
 *
 * 前置：data/kb.db 已索引（跑过 src/search/init.ts）
 * 运行：tsx test/run-knowledge-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { HybridSearch } from '../src/search/search';

const BASE = process.env.LLM_BASE_URL ?? '';
const KEY = process.env.LLM_API_KEY ?? '';
const MODEL = process.env.LLM_MODEL ?? '';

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
  if (!BASE || !KEY || !MODEL) {
    console.error('缺少环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL');
    process.exit(1);
  }

  // 检索组件
  const dbPath = path.join(process.cwd(), 'data', 'kb.db');
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({
    apiKey: process.env.MODELSCOPE_API_KEY ?? '',
    baseUrl: process.env.MODELSCOPE_BASE_URL,
  });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]));
  const searchTool = createSearchKnowledgeTool({ search });

  // agent
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registry.register(searchTool);
  const agent = createAgent({
    provider,
    model: MODEL,
    tools: registry,
    maxIterations: 8,
    systemPrompt:
      '你是企业知识库助手。回答必须基于检索到的资料，不要编造。' +
      '回答时注明来源（文档标题 + 章节）。用户问题涉及知识库内容时，先调用 search_knowledge 检索。',
  });

  console.log(`[test] model=${MODEL} tools=${registry.list().map((t) => t.definition.name).join(',')}`);

  // ---- 用例 1：单轮检索（故障代码） ----
  console.log('\n[用例1] 单轮检索：故障代码 E1 怎么处理');
  {
    const r = await agent.run('X200 显示故障代码 E1 是什么问题？怎么处理？');
    for (const ex of r.executions) {
      const args = JSON.parse(ex.call.arguments);
      console.log(`  [tool] search_knowledge(query="${args.query}") → ${ex.ok ? `${ex.result.slice(0, 80)}...` : 'FAIL'}`);
    }
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('触发了检索工具', r.executions.length >= 1, `exec=${r.executions.length}`);
    check('工具成功', r.executions.every((e) => e.ok));
    check('回答含温度传感器', r.finalMessage.content?.includes('温度传感器') ?? false, `content=${r.finalMessage.content}`);
    check('回答含处理方式（重启/断电）', /断电|重启/.test(r.finalMessage.content ?? ''));
    check('回答注明来源', /手册|FAQ|文档/.test(r.finalMessage.content ?? ''));
  }

  // ---- 用例 2：多轮检索（复合问题） ----
  console.log('\n[用例2] 多轮检索：X200 保修期多久 + 故障维修');
  {
    const r = await agent.run('X200 的保修期是多久？如果故障代码 E1 在保修期内能免费修吗？');
    console.log(`  [工具调用] ${r.executions.length} 次`);
    for (const ex of r.executions) {
      const args = JSON.parse(ex.call.arguments);
      console.log(`    search_knowledge(query="${args.query}") → ${ex.ok ? `${ex.result.slice(0, 60)}...` : 'FAIL'}`);
    }
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('多次检索（≥2）', r.executions.length >= 2, `exec=${r.executions.length}`);
    check('回答含保修期 24 个月', r.finalMessage.content?.includes('24') ?? false, `content=${r.finalMessage.content}`);
    check('回答区分保修范围', /人为|免费/.test(r.finalMessage.content ?? ''));
  }

  // ---- 用例 3：跨库检索（员工制度） ----
  console.log('\n[用例3] 跨库检索：年假 + 报销');
  {
    const r = await agent.run('我入职 2 年了，年假有几天？出差去一线城市住宿能报销多少？');
    console.log(`  [工具调用] ${r.executions.length} 次`);
    for (const ex of r.executions) {
      const args = JSON.parse(ex.call.arguments);
      console.log(`    search_knowledge(query="${args.query}") → ${ex.ok ? `${ex.result.slice(0, 60)}...` : 'FAIL'}`);
    }
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('回答年假 5 天', r.finalMessage.content?.includes('5') ?? false, `content=${r.finalMessage.content}`);
    check('回答报销 500 元', r.finalMessage.content?.includes('500') ?? false, `content=${r.finalMessage.content}`);
  }

  // ---- 用例 4：非知识库问题（不应检索） ----
  console.log('\n[用例4] 非知识库问题（闲聊）');
  {
    const r = await agent.run('你好，介绍一下你自己');
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('未触发检索', r.executions.length === 0, `exec=${r.executions.length}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
