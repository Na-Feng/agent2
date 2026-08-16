/**
 * Debug：打印 agent loop 实际发送给网关的请求体，确认 tools 是否正确传递。
 */

import 'dotenv/config';
import { createProvider } from '../src/llm/provider';
import { ToolRegistry, registerBuiltinTools } from '../src/tools/registry';

const BASE = process.env.LLM_BASE_URL ?? '';
const KEY = process.env.LLM_API_KEY ?? '';
const MODEL = process.env.LLM_MODEL ?? '';

async function main() {
  // 拦截 fetch：打印请求体
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async (input: any, init?: any) => {
    console.log('\n[debug] === 请求 ===');
    console.log(`[debug] URL: ${input}`);
    console.log(`[debug] body: ${init?.body}`);
    const resp = await origFetch(input, init);
    // 读取响应体（一次性的）
    const clone = resp.clone();
    const text = await clone.text();
    console.log(`[debug] === 响应 (${resp.status}) ===`);
    console.log(`[debug] ${text.slice(0, 2000)}`);
    return resp;
  };

  const provider = createProvider({
    baseUrl: BASE,
    apiKey: KEY,
    protocol: 'openai-chat',
    fetchImpl: (globalThis as any).fetch,
  });

  const registry = new ToolRegistry();
  registerBuiltinTools(registry);

  console.log(`[debug] model=${MODEL} tools=${registry.list().map((t) => t.definition.name).join(',')}`);

  const result = await provider.chat({
    model: MODEL,
    messages: [{ role: 'user', content: '现在几点了？请调用工具查询后告诉我。' }],
    tools: registry.toDefinitions(),
    maxTokens: 200,
  });

  console.log('\n[debug] === 归一化结果 ===');
  console.log(JSON.stringify(result.message, null, 2));
}

main().catch((err) => {
  console.error('[debug] 异常:', err);
  process.exit(1);
});
