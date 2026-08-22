/**
 * 轻量请求不变式：对标 deepseek-harness 的 llm/stream invariant。
 *
 * 在开发态做强校验（抛错），生产态仅 warn，避免静默发散。
 * 调用点：buildLoopRequest 之后、provider.chatStream 之前。
 */

export interface LoopRequestInvariant {
  sessionId?: string;
  model?: string;
  messagesLength: number;
  toolsLength: number;
}

export function assertLoopRequest(opts: LoopRequestInvariant): void {
  const isProd = process.env.NODE_ENV === 'production';
  const fail = (msg: string) => {
    if (isProd) {
      console.warn(`[invariant] ${msg}`);
      return;
    }
    throw new Error(`[invariant] ${msg}`);
  };

  // sessionId 仅在持久化 loop 中必选，fastRag 等无 session 场景可省略
  if (opts.sessionId !== undefined && !opts.sessionId) {
    fail('loop request sessionId is empty');
  }
  if (!opts.model) {
    fail('loop request missing model');
  }
  if (opts.messagesLength === 0) {
    fail('loop request messages is empty');
  }
  if (opts.toolsLength < 0) {
    fail('loop request toolsLength < 0');
  }
}
