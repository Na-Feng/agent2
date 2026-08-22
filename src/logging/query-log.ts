/**
 * 查询日志记录器（生产评估的地基）。
 *
 * 每次 agent 回答落一条 NDJSON 记录，用户行为（点击引用/点赞点踩）按 query_id 更新。
 * 日志是生产评估的原料：CTR/MRR-近似/反馈率等在线指标都从它算。
 *
 * 文件格式（追加写，JSON Lines）：
 *   {"query_id":"...","query":"...","timestamp":"...","retrieved":[...],
 *    "citations":[...],"verdicts":[...],"took_ms":1200,
 *    "timing":{"model_first_byte_ms":180,"model_rounds":[],"tools":[]}}
 *   {"query_id":"...","clicked":"[1]","feedback":"up"}
 *
 * 两段式：
 *   1. logQuery() —— agent 回答后调用（写检索结果 + 引用 + 耗时）
 *   2. updateFeedback() —— 用户点击引用/点赞点踩时调用（按 query_id 更新）
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StructuredCitation } from '../llm/agent';
import type { CitationVerdict } from '../validation/evidence';

export interface QueryLogEntry {
  query_id: string;
  query: string;
  timestamp: string;
  /** 检索结果 top-k 的文档（含分数） */
  retrieved: { docId: string; title: string; score: number }[];
  /** 结构化引用（含 verdict） */
  citations: StructuredCitation[];
  /** 引用验证结果 */
  verdicts: CitationVerdict[];
  /** agent 耗时 ms */
  took_ms: number;
  /** 分阶段耗时（相对本次查询开始，旧日志可没有该字段） */
  timing?: QueryTiming;
  /** 运行错误信息（agent 抛异常时记录，失败样本也是评测数据） */
  error?: string;
  /** 用户行为（两段式第二段写入） */
  clicked?: string | null; // 用户点击的引用标记，如 "[1]"
  feedback?: 'up' | 'down' | null;
  /** 审计扩展（企业一期新增，向后兼容） */
  session_id?: string;
  client_ip?: string;
  guard?: { verdict: 'pass' | 'flag' | 'block'; reason?: string; matched?: string };
  redacted?: boolean;
}

export interface ModelRoundTiming {
  /** 模型轮次，从 1 开始 */
  round: number;
  /** 相对查询开始的模型请求开始时间 */
  started_ms: number;
  /** 相对查询开始收到首个 SSE 数据块的时间 */
  first_byte_ms?: number;
  /** 相对查询开始的模型请求结束时间 */
  ended_ms?: number;
  /** 本轮模型请求耗时 */
  elapsed_ms?: number;
  /** 模型结束原因 */
  finish_reason?: string;
  /** 本轮模型发起的工具调用数 */
  tool_call_count: number;
}

export interface ToolTiming {
  name: string;
  call_id?: string;
  /** 相对查询开始的工具开始时间 */
  started_ms: number;
  /** 相对查询开始的工具结束时间 */
  ended_ms?: number;
  /** 工具耗时 */
  elapsed_ms?: number;
  ok?: boolean;
}

export interface QueryTiming {
  /** 本次查询所有模型轮次中最早的首字节时间 */
  model_first_byte_ms?: number;
  model_rounds: ModelRoundTiming[];
  tools: ToolTiming[];
}

export interface QueryLoggerConfig {
  /** 日志文件路径，默认 rag_eval/logs/queries.ndjson */
  filePath?: string;
}

export class QueryLogger {
  private filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(config: QueryLoggerConfig = {}) {
    this.filePath = config.filePath ?? path.join(process.cwd(), 'rag_eval', 'logs', 'queries.ndjson');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  /** agent 回答后记录一条查询日志 */
  async logQuery(entry: Omit<QueryLogEntry, 'query_id' | 'timestamp'>, queryId?: string): Promise<string> {
    const id = queryId ?? `q_${randomUUID().slice(0, 8)}`;
    const record: QueryLogEntry = {
      query_id: id,
      query: entry.query,
      timestamp: new Date().toISOString(),
      retrieved: entry.retrieved,
      citations: entry.citations,
      verdicts: entry.verdicts,
      took_ms: entry.took_ms,
      ...(entry.timing ? { timing: entry.timing } : {}),
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.session_id ? { session_id: entry.session_id } : {}),
      ...(entry.client_ip ? { client_ip: entry.client_ip } : {}),
      ...(entry.guard ? { guard: entry.guard } : {}),
      ...(entry.redacted !== undefined ? { redacted: entry.redacted } : {}),
      clicked: null,
      feedback: null,
    };
    await this.append(JSON.stringify(record));
    return id;
  }

  /** 用户行为更新（点击引用 / 点赞点踩），按 query_id 找到原始记录更新 */
  async updateFeedback(queryId: string, update: { clicked?: string; feedback?: 'up' | 'down' }): Promise<void> {
    const records = await this.readAll();
    let found = false;
    for (const rec of records) {
      if (rec.query_id === queryId) {
        if (update.clicked !== undefined) rec.clicked = update.clicked;
        if (update.feedback !== undefined) rec.feedback = update.feedback;
        found = true;
        break;
      }
    }
    if (!found) {
      // 找不到：作为独立行为记录追加（生产里可能有日志丢失）
      await this.append(JSON.stringify({ query_id: queryId, ...update, timestamp: new Date().toISOString() }));
      return;
    }
    // 重写整个文件（NDJSON 不支持原地改，生产应该用 DB；小规模可接受）
    await this.rewriteAll(records);
  }

  /** 读取全部日志记录（内存，小规模用） */
  async readAll(): Promise<QueryLogEntry[]> {
    if (!fs.existsSync(this.filePath)) return [];
    const lines = fs.readFileSync(this.filePath, 'utf-8').split('\n').filter(Boolean);
    const records: QueryLogEntry[] = [];
    for (const line of lines) {
      try {
        records.push(JSON.parse(line) as QueryLogEntry);
      } catch {
        /* 损坏行忽略 */
      }
    }
    return records;
  }

  get path(): string {
    return this.filePath;
  }

  private append(line: string): Promise<void> {
    this.writeQueue = this.writeQueue.then(() =>
      fs.promises.appendFile(this.filePath, line + '\n', 'utf-8'),
    );
    return this.writeQueue;
  }

  private async rewriteAll(records: QueryLogEntry[]): Promise<void> {
    const lines = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
    this.writeQueue = this.writeQueue.then(() => fs.promises.writeFile(this.filePath, lines, 'utf-8'));
    return this.writeQueue;
  }
}
