import 'dotenv/config';
import { createProvider } from '../src/llm/provider';
import { createRouter } from '../src/llm/router';

async function main() {
  const routerProvider = createProvider({ baseUrl: 'https://api.siliconflow.cn/v1', apiKey: process.env.SILICONFLOW_API_KEY!, protocol: 'openai-chat' });
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3-8B' });
  const history = [
    { role: 'user' as const, content: '今天天气怎么样？' },
    { role: 'assistant' as const, content: '请问您在哪个城市？' },
  ];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const intent = await router.classify('我在天津', history);
    console.log(`第${i + 1}次: ${intent} (${Date.now() - t0}ms)`);
  }
}
main();
