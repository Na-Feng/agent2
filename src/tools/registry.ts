/**
 * 工具注册表：Agent 可调用的工具。
 *
 * 工具 = 定义（给模型的 JSON Schema）+ 执行函数。
 * 后续的检索工具（search_knowledge_base）、权限校验都会注册在这里。
 */

import type { ToolDefinition } from '../llm/types';

export interface Tool {
  /** 暴露给模型的工具定义 */
  definition: ToolDefinition;
  /** 实际执行。参数已由调用方 JSON.parse 过。 */
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): void {
    if (this.tools.has(tool.definition.name)) {
      throw new Error(`工具已存在: ${tool.definition.name}`);
    }
    this.tools.set(tool.definition.name, tool);
  }

  get(name: string): Tool {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`工具未注册: ${name}`);
    return tool;
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  /** 转换成协议无关的工具定义列表，直接传给 Provider */
  toDefinitions(): ToolDefinition[] {
    return this.list().map((t) => t.definition);
  }
}

// ---------- 内置示例工具 ----------

/** 获取当前时间（含时区）。验证工具调用的最小示例。 */
export const currentTimeTool: Tool = {
  definition: {
    type: 'function',
    name: 'get_current_time',
    description: '获取当前日期和时间。当用户询问"现在几点"、"今天日期"等时调用。',
    parameters: {
      type: 'object',
      properties: {
        timezone: {
          type: 'string',
          description: 'IANA 时区名，如 Asia/Shanghai；缺省用服务器时区',
        },
      },
    },
  },
  async execute(args) {
    const tz = typeof args.timezone === 'string' ? args.timezone : undefined;
    const now = new Date();
    const str = tz
      ? new Intl.DateTimeFormat('zh-CN', {
          timeZone: tz,
          dateStyle: 'full',
          timeStyle: 'long',
        }).format(now)
      : now.toLocaleString('zh-CN');
    return { iso: now.toISOString(), timezone: tz ?? 'local', formatted: str };
  },
};

/** 简单四则运算计算器。验证多轮工具调用。 */
export const calculatorTool: Tool = {
  definition: {
    type: 'function',
    name: 'calculator',
    description: '执行四则运算。表达式必须只含数字和 + - * / ( )。',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '如 "12 + 34 * (5 - 2)"' },
      },
      required: ['expression'],
    },
  },
  async execute(args) {
    const expr = String(args.expression ?? '');
    if (!/^[0-9+\-*/().\s]+$/.test(expr)) {
      throw new Error(`非法表达式: ${expr}`);
    }
    // eslint-disable-next-line no-new-func
    const result = Function(`"use strict"; return (${expr});`)();
    if (typeof result !== 'number' || !Number.isFinite(result)) {
      throw new Error(`表达式结果非有限数字: ${expr}`);
    }
    return { expression: expr, result };
  },
};

/** 注册内置示例工具 */
export function registerBuiltinTools(registry: ToolRegistry): void {
  registry.register(currentTimeTool);
  registry.register(calculatorTool);
}
