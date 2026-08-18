/**
 * fetch_url 工具：抓取公开 URL 内容。
 *
 * 借鉴 Claude Code 的降级策略：web_search 不可用时，agent 直接抓数据源 API
 * （如 wttr.in 天气、公开 API）。
 *
 * 安全（SSRF 防护）：
 *   - 只允许 http/https
 *   - 拒绝内网/私网 IP（防止攻击内网资源）
 *   - 限制响应大小（防内存攻击）
 *   - 超时
 *
 * 注册为 agent 工具：模型可自主调用（如天气/新闻/实时数据）。
 */

import dns from 'node:dns/promises';
import type { Tool } from './registry';

export interface FetchUrlConfig {
  /** 最大响应字节数，默认 100KB */
  maxBytes?: number;
  /** 超时 ms，默认 15000 */
  timeoutMs?: number;
  /** 自定义 HTTP 客户端（测试注入用） */
  fetchImpl?: typeof fetch;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    if (!reason.name) reason.name = 'AbortError';
    return reason;
  }
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError(signal.reason);
}

/** 等待一个 Promise，同时让调用方的取消信号立即结束等待。 */
async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(createAbortError(signal.reason));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** 判断 IP 是否内网/私网（SSRF 防护），支持 IPv4 + IPv6 */
function isPrivateIp(ip: string): boolean {
  // IPv6 回环/链路本地
  if (ip === '::1' || ip === '::' || ip.startsWith('fe80:')) return true;
  // IPv4-mapped IPv6（::ffff:192.168.1.1）
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts;
  // 10.x / 172.16-31.x / 192.168.x / 127.x / 0.x / 169.254.x / 100.64-127.x
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function createFetchUrlTool(config: FetchUrlConfig = {}): Tool {
  const maxBytes = config.maxBytes ?? 100 * 1024;
  const timeoutMs = config.timeoutMs ?? 15_000;
  const fetchImpl = config.fetchImpl ?? fetch;

  return {
    definition: {
      type: 'function',
      name: 'fetch_url',
      description:
        '抓取一个公开 URL 的内容（网页/API/JSON）。当需要实时信息（天气、新闻、股价、公开数据）且知识库没有时使用。' +
        '只允许访问公开的 http/https 网址。返回内容文本（超长截断）。',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '要抓取的完整 URL，如 https://wttr.in/北京?lang=zh&format=j1',
          },
        },
        required: ['url'],
      },
    },

    async execute(args, signal) {
      const url = String(args.url ?? '').trim();
      if (!url) throw new Error('fetch_url 需要 url 参数');
      throwIfAborted(signal);

      // 1. 协议校验
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`非法 URL: ${url}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`只允许 http/https，当前: ${parsed.protocol}`);
      }

      // 2. SSRF 防护：解析域名 → 检查 IP 是否内网
      try {
        const host = parsed.hostname;
        // 跳过 localhost（错误带 SSRF 标记，catch 不会吞掉）
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
          throw new Error('不允许访问本地地址（SSRF 防护）');
        }
        // 域名解析（若 hostname 是 IP 直接查）
        const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host);
        const ips = isIp
          ? [host]
          : (await awaitWithSignal(dns.lookup(host, { all: true }), signal)).map((a) => a.address);
        for (const ip of ips) {
          if (isPrivateIp(ip)) {
            throw new Error(`拒绝访问内网地址: ${ip}（SSRF 防护）`);
          }
        }
      } catch (err) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        // 重抛所有 SSRF 拦截错误；仅 DNS 解析失败放行
        if (err instanceof Error && (err.message.includes('SSRF') || err.message.includes('本地地址'))) throw err;
      }

      // 3. 抓取（限大小 + 超时）
      const controller = new AbortController();
      const onParentAbort = () => controller.abort(signal?.reason);
      if (signal?.aborted) {
        onParentAbort();
      } else {
        signal?.addEventListener('abort', onParentAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const resp = await fetchImpl(url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'kb-agent/1.0' },
          redirect: 'follow',
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
        }
        // 限制响应大小
        const reader = resp.body?.getReader();
        if (!reader) throw new Error('响应无 body');
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.length;
            if (total > maxBytes) {
              throw new Error(`响应超过 ${maxBytes} 字节，已截断`);
            }
            chunks.push(value);
          }
        }
        const text = Buffer.concat(chunks).toString('utf-8');
        // 截断给模型的文本（保留开头，避免塞爆上下文）
        const truncated = text.length > 4000 ? text.slice(0, 4000) + '\n...(截断)' : text;
        return {
          url,
          status: resp.status,
          content_type: resp.headers.get('content-type') ?? 'unknown',
          content: truncated,
        };
      } catch (err) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        if (err instanceof Error && err.name === 'AbortError') {
          throw new Error(`请求超时（${timeoutMs}ms）`);
        }
        throw err;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    },
  };
}
