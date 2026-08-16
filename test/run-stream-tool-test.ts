/**
 * 流式工具调用测试：直接连接真实网关，验证 SSE 流式下的 tool_calls 解析。
 *
 * 目的：
 *   1. 观察 DeepSeek-v4-flash 在流式模式下 tool_calls 的原始分片格式
 *      （OpenAI 标准是 index 分片，但各网关差异大）
 *   2. 验证适配器的流式 tool_calls 累积拼接是否正确
 *
 * 运行：tsx test/run-stream-tool-test.ts
 */

import 'dotenv/config';
import { createProvider } from '../src/llm/provider';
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
    console.error('缺少环境变量');
    process.exit(1);
  }
  console.log(`[test] 连接真实网关: ${BASE}  model=${MODEL}`);

  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registerBuiltinTools(registry);

  // ---- 用例 1：流式 + 工具调用（get_current_time） ----
  console.log('\n[用例1] 流式 + get_current_time 工具调用');
  {
    const events: { type: string; data?: string }[] = [];
    const toolAccum: Map<number, { id: string; name: string; args: string }> = new Map();

    for await (const ev of provider.chatStream({
      model: MODEL,
      messages: [
        { role: 'system', content: '你是助手。需要实时信息时调用工具。' },
        { role: 'user', content: '现在几点了？请调用工具查询后告诉我。' },
      ],
      tools: registry.toDefinitions(),
      maxTokens: 200,
    })) {
      events.push({ type: ev.type, data: ev.type === 'tool_call_delta' ? `${ev.id}|${ev.name}|${ev.argumentsDelta}` : undefined });
      if (ev.type === 'tool_call_delta') {
        toolAccum.set(1, { id: ev.id, name: ev.name, args: ev.argumentsDelta });
      }
    }

    console.log(`  [事件流] ${events.map((e) => e.type).join(', ')}`);
    console.log(`  [tool_call_delta] ${events.filter((e) => e.type === 'tool_call_delta').map((e) => e.data).join(' | ')}`);

    const tool = [...toolAccum.values()][0];
    check('收到 tool_call_delta', events.some((e) => e.type === 'tool_call_delta'), `events=${events.map((e) => e.type).join(',')}`);
    check('收到 finish', events.some((e) => e.type === 'finish'), `events=${events.map((e) => e.type).join(',')}`);
    check('工具名是 get_current_time', tool?.name === 'get_current_time', `name=${tool?.name}`);
    check('参数完整', !!tool?.args && tool.args.length > 0, `args=${tool?.args}`);
  }

  // ---- 用例 2：非流式对照（验证同一请求非流式能触发） ----
  console.log('\n[用例2] 非流式对照（同一请求）');
  {
    const result = await provider.chat({
      model: MODEL,
      messages: [
        { role: 'system', content: '你是助手。需要实时信息时调用工具。' },
        { role: 'user', content: '现在几点了？请调用工具查询后告诉我。' },
      ],
      tools: registry.toDefinitions(),
      maxTokens: 200,
    });
    check('非流式触发 toolCalls', result.message.toolCalls?.length ? true : false, `toolCalls=${JSON.stringify(result.message.toolCalls)}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
