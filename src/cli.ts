/**
 * CLI 交互入口：测试 agent loop。
 *
 * 用法：
 *   npm run cli          # 读 .env 连真实网关
 *   npm run cli:mock     # 连本地 mock server（无网关也能测）
 *
 * 环境变量：LLM_BASE_URL / LLM_API_KEY / LLM_MODEL / LLM_PROTOCOL / AGENT_MAX_ITERATIONS
 */

import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { createProvider } from './llm/provider';
import { createAgent } from './llm/agent';
import { ToolRegistry, registerBuiltinTools } from './tools/registry';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`缺少环境变量 ${name}（可复制 .env.example 为 .env）`);
  return v;
}

async function main() {
  const protocol = (process.env.LLM_PROTOCOL ?? 'openai-chat') as 'openai-chat';
  const provider = createProvider({
    baseUrl: requireEnv('LLM_BASE_URL'),
    apiKey: requireEnv('LLM_API_KEY'),
    protocol,
  });
  const model = requireEnv('LLM_MODEL');

  const registry = new ToolRegistry();
  registerBuiltinTools(registry);

  const agent = createAgent({
    provider,
    model,
    tools: registry,
    maxIterations: Number(process.env.AGENT_MAX_ITERATIONS ?? 8),
    systemPrompt:
      '你是企业内部助手。回答要准确、简洁；不确定时明确说明。需要查询实时信息（时间、计算等）时优先调用工具。',
  });

  console.log(`\n[agent] provider=${provider.name} model=${model} base=${process.env.LLM_BASE_URL}`);
  console.log(`[agent] 可用工具: ${registry.list().map((t) => t.definition.name).join(', ')}\n`);
  console.log('输入问题（输入 exit 退出）:\n');

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      const input = (await rl.question('你> ')).trim();
      if (!input) continue;
      if (input.toLowerCase() === 'exit' || input.toLowerCase() === 'quit') break;

      try {
        const result = await agent.run(input);

        // 打印工具调用轨迹（审计视角）
        for (const ex of result.executions) {
          const status = ex.ok ? '✓' : '✗';
          console.log(`\n  ${status} [tool] ${ex.call.name}(${ex.call.arguments}) → ${ex.result.slice(0, 200)} (${ex.elapsedMs}ms)`);
        }

        console.log(`\n[agent] ${result.finalMessage.content}\n`);
        if (result.iterations > 1) {
          console.log(`(共 ${result.iterations} 轮迭代完成)\n`);
        }
      } catch (err) {
        console.error(`\n[error] ${err instanceof Error ? err.message : err}\n`);
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
