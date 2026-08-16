import { createFetchUrlTool } from '../src/tools/fetch-url';
import dns from 'node:dns/promises';

async function main() {
  // 1. 直接看 new URL 的 hostname
  const u = new URL('http://localhost:3000/');
  console.log('hostname:', JSON.stringify(u.hostname));

  // 2. 直接看 isPrivateIp 逻辑（手动内联）
  const host = u.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    console.log('第89行会拦截');
  } else {
    console.log('第89行不会拦截! host=', JSON.stringify(host));
  }

  // 3. DNS 解析 localhost
  try {
    const ips = await dns.lookup('localhost', { all: true });
    console.log('DNS localhost:', ips.map(a => a.address));
  } catch (e) { console.log('DNS err', (e as Error).message); }
}
main();
