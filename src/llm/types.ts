/**
 * 协议无关的 LLM 类型定义。
 *
 * 业务代码只与这里的类型打交道，协议差异（chat / response / message）
 * 全部隔离在 adapters/ 里。
 */

/** 消息角色（协议无关的规范形式） */
export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** 模型发起的一次工具调用 */
export interface ToolCall {
  /** 调用 ID，回填 tool 结果时用 */
  id: string;
  /** 工具名 */
  name: string;
  /** 参数（JSON 字符串，尚未解析） */
  arguments: string;
}

/** 统一消息结构 */
export interface ChatMessage {
  role: Role;
  /** assistant 的 toolCalls 消息 content 通常为 null */
  content: string | null;
  /** assistant 消息携带的工具调用 */
  toolCalls?: ToolCall[];
  /** tool 消息：这次结果属于哪个工具调用 */
  toolCallId?: string;
  /** tool 消息：工具名（部分协议回填时需要） */
  name?: string;
}

/** 工具定义（JSON Schema 风格，OpenAI 兼容） */
export interface ToolDefinition {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 一次对话请求（协议无关） */
export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /** 可选请求取消信号（Router 超时/客户端中断时使用） */
  signal?: AbortSignal;
  /** 流式响应收到首个 SSE 数据块时回调（仅观测，不改变协议载荷） */
  onFirstByte?: () => void;
}

/** 非流式响应 */
export interface ChatResult {
  message: ChatMessage;
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
  /** 触发终止的原因 */
  finishReason?: string;
}

/** 流式事件（协议无关） */
export type StreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call_delta'; id: string; name: string; argumentsDelta: string }
  | { type: 'finish'; finishReason: string }
  | { type: 'truncated'; message: string }
  | { type: 'error'; message: string };
