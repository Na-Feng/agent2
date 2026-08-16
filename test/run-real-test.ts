/**
 * 真实网关端到端测试：验证 agent loop 的完整工具编排逻辑。
 *
 * 前置：.env 已配置 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL（deepseek-v4-flash）
 *
 * 运行：tsx test/run-real-test.ts
 * 环境变量覆盖：LLM_BASE_URL / LLM_API_KEY / LLM_MODEL
 */

import 'dotenv/config';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry, registerBuiltinTools } from '../src/tools/registry';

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
    console.error('缺少环境变量：请先配置 .env 或设置 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL');
    process.exit(1);
  }
  console.log(`[test] 连接真实网关: ${BASE}  model=${MODEL}`);

  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registerBuiltinTools(registry);
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  // ---- 用例 1：基本对话（无工具） ----
  console.log('\n[用例1] 基本对话');
  {
    const r = await agent.run('你好，请只回复"收到"两个字');
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('直接回答非空', !!r.finalMessage.content);
    check('无工具执行', r.executions.length === 0, `executions=${r.executions.length}`);
    check('迭代次数 = 1', r.iterations === 1, `iterations=${r.iterations}`);
  }

  // ---- 用例 2：工具调用（当前时间） ----
  console.log('\n[用例2] 工具调用 get_current_time');
  {
    const r = await agent.run('现在几点了？请调用工具查询后告诉我。');
    for (const ex of r.executions) {
      console.log(`  [tool] ${ex.call.name} → ${ex.result.slice(0, 120)} (${ex.ok ? '✓' : '✗'})`);
    }
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('触发了工具调用', r.executions.length > 0, `executions=${r.executions.length}`);
    check('工具执行成功', r.executions.every((e) => e.ok));
    check('迭代次数 = 2', r.iterations === 2, `iterations=${r.iterations}`);
    check('回答引用了时间', /时间|日期|时/.test(r.finalMessage.content ?? ''));
  }

  // ---- 用例 3：多轮工具调用（先算后答） ----
  console.log('\n[用例3] 多轮工具调用（calculator）');
  {
    const r = await agent.run('请用计算器工具计算 12 * 8 的结果，然后告诉我。');
    for (const ex of r.executions) {
      console.log(`  [tool] ${ex.call.name}(${ex.call.arguments}) → ${ex.result.slice(0, 120)} (${ex.ok ? '✓' : '✗'})`);
    }
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('至少一次工具调用', r.executions.length >= 1, `executions=${r.executions.length}`);
    check('工具是 calculator', r.executions[0]?.call.name === 'calculator', `name=${r.executions[0]?.call.name}`);
    check('结果为 96', r.finalMessage.content?.includes('96') ?? false, `content=${r.finalMessage.content}`);
  }

  // ---- 用例 4：流式事件归一化 ----
  console.log('\n[用例4] 流式输出（SSE → 统一事件流）');
  {
    const events: string[] = [];
    let text = '';
    for await (const ev of provider.chatStream({
      model: MODEL,
      messages: [{ role: 'user', content: '用一句话介绍你自己' }],
    })) {
      events.push(ev.type);
      if (ev.type === 'text_delta') text += ev.delta;
    }
    console.log(`  [流式文本] ${text.slice(0, 100)}`);
    check('收到 text_delta', events.includes('text_delta'), `events=${events.join(',')}`);
    check('收到 finish', events.includes('finish'), `events=${events.join(',')}`);
    check('流式文本非空', text.length > 0);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
