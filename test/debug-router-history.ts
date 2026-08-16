import 'dotenv/config';
import { createProvider } from '../src/llm/provider';
import { createRouter, refineIntent } from '../src/llm/router';

async function main() {
  const routerProvider = createProvider({ baseUrl: 'https://api.siliconflow.cn/v1', apiKey: process.env.SILICONFLOW_API_KEY!, protocol: 'openai-chat' });
  const router = createRouter({ provider: routerProvider, model: 'Qwen/Qwen3-8B' });
  const history = [
    { role: 'user' as const, content: '今天天气怎么样？' },
    { role: 'assistant' as const, content: '请问您在哪个城市？' },
  ];
  const intent = await router.classify('我在天津', history);
  console.log('classify 结果:', intent);
  console.log('refineIntent 直接测:', refineIntent('kb', '我在天津', true));
}
main();
