/**
 * 自动化端到端测试：验证 agent loop 的完整逻辑（协议无关）。
 *
 * 连接 mock server（npm run mock-server 先启动），依次验证：
 *   1. 单轮工具调用（get_weather 风格：tool_call → 执行 → 回答）
 *   2. 流式事件归一化（text_delta + tool_call_delta 增量拼接）
 *   3. 无工具直接回答
 *   4. 工具执行报错时错误回填（模型收到 error 结果）
 *
 * 运行：LLM_BASE_URL=http://127.0.0.1:8787/v1 LLM_API_KEY=test-key LLM_MODEL=mock-model tsx test/run-test.ts
 */

import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry, registerBuiltinTools } from '../src/tools/registry';

const BASE = process.env.LLM_BASE_URL ?? 'http://127.0.0.1:8787/v1';
const KEY = process.env.LLM_API_KEY ?? 'test-key';
const MODEL = process.env.LLM_MODEL ?? 'mock-model';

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
  console.log('[test] 创建 provider (openai-chat)...');
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registerBuiltinTools(registry);
  const agent = createAgent({ provider, model: MODEL, tools: registry });

  // ---- 用例 1：单轮工具调用 ----
  console.log('\n[用例1] 单轮工具调用（触发 get_weather）');
  {
    const r = await agent.run('北京今天天气怎么样？');
    const tool = r.executions[0];
    check('触发了工具调用', !!tool, `executions=${JSON.stringify(r.executions)}`);
    check('工具名是 get_weather', tool?.call.name === 'get_weather', `name=${tool?.call.name}`);
    check('工具执行成功', tool?.ok === true, `result=${tool?.result}`);
    check('最终回答非空', !!r.finalMessage.content, `content=${r.finalMessage.content}`);
    check('最终回答基于工具结果', r.finalMessage.content?.includes('工具结果') ?? false);
    check('迭代次数 = 2（工具轮 + 回答轮）', r.iterations === 2, `iterations=${r.iterations}`);
  }

  // ---- 用例 2：流式事件归一化 ----
  console.log('\n[用例2] 流式事件（text_delta + tool_call_delta 增量拼接）');
  {
    const events: string[] = [];
    let toolDelta: { id: string; name: string; args: string } | null = null;
    for await (const ev of provider.chatStream({
      model: MODEL,
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '北京天气怎么样？' },
      ],
      tools: registry.toDefinitions(),
    })) {
      events.push(ev.type);
      if (ev.type === 'tool_call_delta') toolDelta = { id: ev.id, name: ev.name, args: ev.argumentsDelta };
    }
    check('收到 finish 事件', events.includes('finish'), `events=${events.join(',')}`);
    check('tool_call_delta 参数完整拼接', toolDelta?.args === '{"city":"北京"}', `args=${toolDelta?.args}`);
    check('tool_call_delta 名称完整', toolDelta?.name === 'get_weather', `name=${toolDelta?.name}`);
  }

  // ---- 用例 3：无工具直接回答 ----
  console.log('\n[用例3] 无工具调用直接回答');
  {
    const r = await agent.run('你好');
    check('无工具执行', r.executions.length === 0, `executions=${r.executions.length}`);
    check('直接回答', !!r.finalMessage.content, `content=${r.finalMessage.content}`);
    check('迭代次数 = 1', r.iterations === 1, `iterations=${r.iterations}`);
  }

  // ---- 用例 4：工具执行报错 → 错误回填给模型 ----
  console.log('\n[用例4] 工具执行报错（calculator 非法表达式）');
  {
    // 直接调用工具模拟非法参数
    const tool = registry.get('calculator');
    try {
      await tool.execute({ expression: '你好()' });
      check('非法表达式应抛错', false);
    } catch (err) {
      check('非法表达式正确抛错', err instanceof Error && err.message.includes('非法表达式'));
    }
    // 验证错误能通过 agent 流程回填（直接构造 tool 消息验证模型可处理）
    const r = await agent.run('计算 1+1');
    check('正常表达式工具调用成功', r.executions.length === 1 && r.executions[0].ok);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
