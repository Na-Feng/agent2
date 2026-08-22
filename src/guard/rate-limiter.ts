/**
 * 进程内滑动窗口限流（对标企业网关的单机限流底线）。
 * key = IP / sessionId 组合，默认 60s 窗口 20 次。
 * 单机内存实现：多实例部署时需外置 Redis，本项目单进程适用。
 */

export interface RateLimitConfig {
  enabled?: boolean;
  windowMs?: number;
  max?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs?: number;
}

const buckets = new Map<string, number[]>();

export function resolveRateLimitConfig(overrides?: RateLimitConfig): Required<RateLimitConfig> {
  return {
    enabled: overrides?.enabled ?? (process.env.RATE_LIMIT_ENABLED ?? 'true') !== 'false',
    windowMs: overrides?.windowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000),
    max: overrides?.max ?? Number(process.env.RATE_LIMIT_MAX ?? 20),
  };
}

export function checkRateLimit(key: string, config?: RateLimitConfig): RateLimitResult {
  const { enabled, windowMs, max } = resolveRateLimitConfig(config);
  if (!enabled) return { allowed: true, remaining: max };
  const now = Date.now();
  const bucket = buckets.get(key) ?? [];
  const valid = bucket.filter((t) => now - t < windowMs);
  if (valid.length >= max) {
    const oldest = valid[0] ?? now;
    const retryAfterMs = Math.max(0, windowMs - (now - oldest));
    buckets.set(key, valid);
    return { allowed: false, remaining: 0, retryAfterMs };
  }
  valid.push(now);
  buckets.set(key, valid);
  return { allowed: true, remaining: max - valid.length };
}

export function resetRateLimit(key?: string): void {
  if (key) buckets.delete(key);
  else buckets.clear();
}

export function extractClientKey(req: { headers: { get(name: string): string | null } }, sessionId?: string): string {
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = req.headers.get('x-real-ip')?.trim();
  const ip = forwarded || realIp || req.headers.get('cf-connecting-ip')?.trim() || 'unknown';
  return sessionId ? `${ip}:${sessionId}` : ip;
}
