/**
 * Provider 接口：业务代码只依赖这个抽象。
 *
 * 三种协议各自实现：
 *   - openai-chat      /v1/chat/completions   （DeepSeek/Qwen/GLM/Grok 等通用）
 *   - openai-response  /v1/responses          （OpenAI 新协议，尚未实现）
 *   - anthropic-message /v1/messages          （Claude 协议，尚未实现）
 */

import type { ChatOptions, ChatResult, StreamEvent } from './types';
import { createOpenAIChatProvider } from './adapters/openai-chat';

export type ProtocolName = 'openai-chat' | 'openai-response' | 'anthropic-message';

export interface ChatProvider {
  readonly name: ProtocolName;
  /** 非流式：返回完整消息（含 toolCalls） */
  chat(options: ChatOptions): Promise<ChatResult>;
  /** 流式：归一化成统一事件流 */
  chatStream(options: ChatOptions): AsyncIterable<StreamEvent>;
}

export interface ProviderConfig {
  baseUrl: string; // 如 http://gateway:8317/v1
  apiKey: string;
  protocol: ProtocolName;
  /** 自定义 HTTP 客户端（测试注入用） */
  fetchImpl?: typeof fetch;
}

export function createProvider(config: ProviderConfig): ChatProvider {
  switch (config.protocol) {
    case 'openai-chat':
      return createOpenAIChatProvider(config);
    case 'openai-response':
    case 'anthropic-message':
      throw new Error(`协议 ${config.protocol} 尚未实现，当前支持 openai-chat`);
    default:
      throw new Error(`未知协议: ${config.protocol}`);
  }
}
