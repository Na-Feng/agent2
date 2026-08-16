/**
 * Debug: localhost SSRF 防护为什么没拦截。
 */
import { createFetchUrlTool } from '../src/tools/fetch-url';

async function main() {
  const tool = createFetchUrlTool({ timeoutMs: 3000 });
  for (const url of ['http://localhost:3000/', 'http://127.0.0.1/']) {
    try {
      const out = await tool.execute({ url });
      console.log(`[${url}] 未拦截! 返回: ${JSON.stringify(out).slice(0, 100)}`);
    } catch (err) {
      console.log(`[${url}] 拦截: ${(err as Error).message}`);
    }
  }
}
main();
