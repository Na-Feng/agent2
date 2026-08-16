/**
 * fetch_url 工具测试：正常抓取 + SSRF 防护。
 *
 * 运行：tsx test/run-fetch-url-test.ts
 */

import { createFetchUrlTool } from '../src/tools/fetch-url';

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
  const tool = createFetchUrlTool({ timeoutMs: 15000 });

  // ---- 用例 1：正常抓取公开 URL（wttr.in） ----
  console.log('\n[用例1] 抓取 wttr.in');
  {
    try {
      const out = await tool.execute({ url: 'https://wttr.in/Tianjin?lang=zh&format=3' });
      const r = out as { url: string; status: number; content: string };
      check('HTTP 200', r.status === 200, `status=${r.status}`);
      check('含天气内容', r.content.length > 0, `content=${r.content.slice(0, 50)}`);
    } catch (err) {
      check('抓取成功', false, (err as Error).message);
    }
  }

  // ---- 用例 2：SSRF 防护 ----
  console.log('\n[用例2] SSRF 防护');
  {
    // 内网 IP
    try {
      await tool.execute({ url: 'http://192.168.1.1/' });
      check('拒绝内网 IP', false);
    } catch (err) {
      check('拒绝内网 IP', /内网|SSRF/.test((err as Error).message), (err as Error).message);
    }
    // localhost
    try {
      await tool.execute({ url: 'http://localhost:3000/' });
      check('拒绝 localhost', false);
    } catch (err) {
      check('拒绝 localhost', /本地|内网/.test((err as Error).message), (err as Error).message);
    }
    // 127.0.0.1
    try {
      await tool.execute({ url: 'http://127.0.0.1/' });
      check('拒绝 127.0.0.1', false);
    } catch (err) {
      check('拒绝 127.0.0.1', /本地|内网/.test((err as Error).message));
    }
    // 非 http 协议
    try {
      await tool.execute({ url: 'file:///etc/passwd' });
      check('拒绝 file 协议', false);
    } catch (err) {
      check('拒绝 file 协议', /http|https/.test((err as Error).message), (err as Error).message);
    }
    // 非法 URL
    try {
      await tool.execute({ url: 'not-a-url' });
      check('拒绝非法 URL', false);
    } catch (err) {
      check('拒绝非法 URL', /非法 URL/.test((err as Error).message));
    }
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
