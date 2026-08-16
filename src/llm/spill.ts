/**
 * Spill：超大工具结果溢出为"预览 + 定位器"。
 *
 * 借鉴 deepseek-harness 的 spill-policy。
 * 问题：检索结果/工具输出可能巨大（父块、整表），全塞上下文浪费 token、稀释语义。
 * 方案：结果超过 maxInlineBytes 时——
 *   1. 全量文本存到 spillStore（侧边存储）
 *   2. 模型侧替换为 head/tail 预览 + 定位器（spillKey）+ 检索提示
 *   3. best-effort：保存失败就保留内联结果（绝不让 spill 失败变成工具错误）
 */

import fs from 'node:fs';
import path from 'node:path';

export interface SpillStore {
  /** 保存全量内容，返回 spillKey（定位器） */
  save(key: string, content: string): string;
  /** 按 key 取全量内容 */
  load(key: string): string | null;
  /** 删除 */
  delete(key: string): void;
}

/** 本地文件 spill 存储（0700 私有目录 + 注入式路径编码防穿越） */
export class LocalSpillStore implements SpillStore {
  private dir: string;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    // 0700 私有
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* Windows 无 chmod 语义，忽略 */
    }
  }

  save(key: string, content: string): string {
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.dir, `${safeKey}.txt`);
    // 防穿越：确认路径在 dir 内
    if (!path.resolve(filePath).startsWith(path.resolve(this.dir))) {
      throw new Error('spill key 非法');
    }
    fs.writeFileSync(filePath, content, 'utf-8');
    return safeKey;
  }

  load(key: string): string | null {
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.dir, `${safeKey}.txt`);
    if (!path.resolve(filePath).startsWith(path.resolve(this.dir))) return null;
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf-8');
  }

  delete(key: string): void {
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filePath = path.join(this.dir, `${safeKey}.txt`);
    if (path.resolve(filePath).startsWith(path.resolve(this.dir)) && fs.existsSync(filePath)) {
      fs.rmSync(filePath);
    }
  }
}

/** 内存 spill 存储（测试用） */
export class MemorySpillStore implements SpillStore {
  private map = new Map<string, string>();
  save(key: string, content: string): string {
    this.map.set(key, content);
    return key;
  }
  load(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  delete(key: string): void {
    this.map.delete(key);
  }
}

export interface SpillConfig {
  /** 内联最大字节数，默认 4000 */
  maxInlineBytes?: number;
  /** 预览 head 长度，默认 500 */
  headChars?: number;
  /** 预览 tail 长度，默认 200 */
  tailChars?: number;
}

export interface SpillResult {
  /** 给模型看的文本（预览或原样） */
  modelText: string;
  /** 是否发生了溢出 */
  spilled: boolean;
  /** spillKey（溢出时有） */
  spillKey?: string;
}

/** 溢出处理：超限则存侧边，返回预览+定位器 */
export function spill(
  store: SpillStore,
  keyPrefix: string,
  content: string,
  config: SpillConfig = {},
): SpillResult {
  const { maxInlineBytes = 4000, headChars = 500, tailChars = 200 } = config;

  // 未超限 → 原样返回
  if (content.length <= maxInlineBytes) {
    return { modelText: content, spilled: false };
  }

  // 超限 → 存侧边（best-effort：失败保留内联）
  try {
    const spillKey = store.save(keyPrefix, content);
    const head = content.slice(0, headChars);
    const tail = content.slice(-tailChars);
    return {
      modelText: `[内容过大，已溢出存储]\n--- 开头 ---\n${head}\n--- 结尾 ---\n${tail}\n[完整内容已保存，spillKey: ${spillKey}。如需要完整内容，请调用 read_spill 工具（参数 spill_key）。]`,
      spilled: true,
      spillKey,
    };
  } catch {
    // best-effort：保存失败保留内联
    return { modelText: content, spilled: false };
  }
}

/** 读取 spill 内容（工具执行时调用） */
export function readSpill(store: SpillStore, spillKey: string): string {
  const content = store.load(spillKey);
  if (content === null) {
    return JSON.stringify({ error: `spill 内容不存在或已过期: ${spillKey}` });
  }
  return content;
}
