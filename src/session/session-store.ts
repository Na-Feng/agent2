/**
 * 会话存储层：SQLite 两表（sessions + messages）。
 *
 * 借鉴 deepseek-harness 的会话设计，但简化为"直接存最终消息"（非事件溯源）：
 *   - 元数据与内容分离：sessions 只存 id/标题/模型/时间，messages 存对话
 *   - seq 单调递增：简化分页与并发追加
 *   - turn 归组：一次 run() = 一个 turn，工具调用与结果同 turn
 *   - 一次事务写一轮：user + 全部 tool + assistant 一起提交
 *
 * 存储：data/sessions.db（与 kb.db 同目录）
 */

import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

export interface SessionRecord {
  id: string;
  title: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  /** 消息数（会话列表展示） */
  messageCount: number;
}

export interface MessageRecord {
  id: number;
  sessionId: string;
  seq: number;
  turn: number;
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  /** assistant 消息的 tool_calls（JSON 数组） */
  toolCalls?: { id: string; name: string; arguments: string }[] | null;
  /** tool 消息配对的 callId */
  toolCallId?: string | null;
  /** assistant 消息的 citations（JSON） */
  citations?: unknown[] | null;
  createdAt: number;
}

export class SessionStore {
  private db: Database.Database;
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    this.db = new Database(filePath);
    this.db.pragma('journal_mode = WAL');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        model TEXT NOT NULL DEFAULT '',
        system_prompt TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        turn INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
        content TEXT,
        tool_calls TEXT,
        tool_call_id TEXT,
        citations TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    `);
    this.migrate();
  }

  /** 轻量迁移：CREATE TABLE IF NOT EXISTS 不会更新已存在的老表，后加的列在这里补齐 */
  private migrate(): void {
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has('system_prompt')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN system_prompt TEXT');
    }
  }

  /** 创建会话（返回 id） */
  createSession(opts: { id?: string; title?: string; model?: string; systemPrompt?: string } = {}): string {
    const id = opts.id ?? `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    this.db
      .prepare('INSERT INTO sessions (id, title, model, system_prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, opts.title ?? '新对话', opts.model ?? '', opts.systemPrompt ?? null, now, now);
    return id;
  }

  /** 保存 system_prompt 快照（恢复会话时还原，防"失忆"） */
  setSystemPrompt(sessionId: string, systemPrompt: string): void {
    this.db.prepare('UPDATE sessions SET system_prompt = ? WHERE id = ?').run(systemPrompt, sessionId);
  }

  /** 获取会话的 system_prompt（恢复用） */
  getSystemPrompt(sessionId: string): string | null {
    const row = this.db.prepare('SELECT system_prompt FROM sessions WHERE id = ?').get(sessionId) as { system_prompt: string | null } | undefined;
    return row?.system_prompt ?? null;
  }

  /** 会话列表（按更新时间倒序，含消息数，支持分页与搜索） */
  listSessions(opts: { limit?: number; offset?: number; search?: string } = {}): {
    sessions: SessionRecord[];
    total: number;
    hasMore: boolean;
  } {
    const limit = opts.limit ?? 50;
    const offset = opts.offset ?? 0;
    const search = opts.search?.trim();

    let countSql = 'SELECT COUNT(*) as total FROM sessions';
    let querySql = `
      SELECT s.id, s.title, s.model, s.created_at, s.updated_at,
             (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) as message_count
      FROM sessions s
    `;
    const params: (string | number)[] = [];

    if (search) {
      countSql += ' WHERE title LIKE ?';
      querySql += ' WHERE s.title LIKE ?';
      params.push(`%${search}%`);
    }

    querySql += ' ORDER BY s.updated_at DESC LIMIT ? OFFSET ?';

    const totalRow = this.db.prepare(countSql).get(...(search ? [`%${search}%`] : [])) as { total: number };
    const total = totalRow?.total ?? 0;

    const rows = this.db.prepare(querySql).all(...params, limit, offset) as {
      id: string;
      title: string;
      model: string;
      created_at: number;
      updated_at: number;
      message_count: number;
    }[];

    const sessions = rows.map((r) => ({
      id: r.id,
      title: r.title,
      model: r.model,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      messageCount: r.message_count,
    }));

    return {
      sessions,
      total,
      hasMore: offset + sessions.length < total,
    };
  }

  /** 会话是否存在 */
  hasSession(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(id);
  }

  /** 获取会话历史消息（按 seq 排序，分页） */
  getMessages(sessionId: string, limit = 100): MessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
      )
      .all(sessionId, limit) as Row[];
    return rows.reverse().map(mapMessage);
  }

  /** 获取某轮之后的消息（增量加载） */
  getMessagesAfter(sessionId: string, seq: number): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq')
      .all(sessionId, seq) as Row[];
    return rows.map(mapMessage);
  }

  /** 一次事务写一轮（user + tool + assistant） */
  appendTurn(
    sessionId: string,
    turn: number,
    messages: Omit<MessageRecord, 'id' | 'sessionId' | 'turn' | 'seq' | 'createdAt'>[],
  ): void {
    const tx = this.db.transaction(() => {
      // 当前最大 seq
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), -1) as max_seq FROM messages WHERE session_id = ?')
        .get(sessionId) as { max_seq: number };
      let seq = maxRow.max_seq + 1;
      const now = Date.now();
      const stmt = this.db.prepare(
        `INSERT INTO messages (session_id, seq, turn, role, content, tool_calls, tool_call_id, citations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const m of messages) {
        stmt.run(
          sessionId,
          seq++,
          turn,
          m.role,
          m.content,
          m.toolCalls ? JSON.stringify(m.toolCalls) : null,
          m.toolCallId ?? null,
          m.citations ? JSON.stringify(m.citations) : null,
          now,
        );
      }
      // 更新会话 updated_at
      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, sessionId);
    });
    tx();
  }

  /** 更新会话标题（首条用户消息截断） */
  updateTitle(sessionId: string, title: string): void {
    this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title.slice(0, 30), sessionId);
  }

  /** 删除会话（级联删消息） */
  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  }

  /**
   * 崩溃恢复：扫描未闭合的工具调用 → 合成 TOOL_OUTCOME_UNKNOWN 错误结果。
   * 借鉴 deepseek-harness 的 interruptedTurnClosers：
   *   - 找到最后一条 assistant 消息里带 tool_calls 但后面没有对应 tool 结果的
   *   - 为每个未闭合调用合成一个"结果未知"的 tool 消息（内置决策指引）
   *   - 保证恢复后历史闭合，provider 不会拒绝 dangling tool call
   */
  repairSession(sessionId: string): void {
    const msgs = this.getMessages(sessionId);
    // 收集已闭合的 tool_call_id
    const closed = new Set<string>();
    for (const m of msgs) {
      if (m.role === 'tool' && m.toolCallId) closed.add(m.toolCallId);
    }
    // 找未闭合的工具调用（assistant 带 toolCalls 但结果缺失）
    const pending: { callId: string; name: string }[] = [];
    for (const m of msgs) {
      if (m.role === 'assistant' && m.toolCalls?.length) {
        for (const tc of m.toolCalls) {
          if (!closed.has(tc.id)) pending.push({ callId: tc.id, name: tc.name });
        }
      }
    }
    if (!pending.length) return; // 无未闭合调用，无需修复

    // 合成 TOOL_OUTCOME_UNKNOWN 错误结果（内置决策指引，借鉴 harness）
    const tx = this.db.transaction(() => {
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), -1) as max_seq FROM messages WHERE session_id = ?')
        .get(sessionId) as { max_seq: number };
      let seq = maxRow.max_seq + 1;
      const now = Date.now();
      const stmt = this.db.prepare(
        `INSERT INTO messages (session_id, seq, turn, role, content, tool_calls, tool_call_id, citations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const p of pending) {
        const content = JSON.stringify({
          error: `工具 ${p.name} 的结果未知（会话可能被中断）。若需重试，只可重试只读/幂等操作；有副作用请先核实外部状态。`,
          code: 'TOOL_OUTCOME_UNKNOWN',
        });
        stmt.run(sessionId, seq++, 999, 'tool', content, null, p.callId, null, now);
      }
    });
    tx();
  }

  close(): void {
    this.db.close();
  }
}

// ---------- 行映射 ----------

interface Row {
  id: number;
  session_id: string;
  seq: number;
  turn: number;
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls: string | null;
  tool_call_id: string | null;
  citations: string | null;
  created_at: number;
}

function mapMessage(row: Row): MessageRecord {
  let toolCalls: MessageRecord['toolCalls'] = null;
  if (row.tool_calls) {
    try {
      toolCalls = JSON.parse(row.tool_calls);
    } catch {
      toolCalls = null;
    }
  }
  let citations: MessageRecord['citations'] = null;
  if (row.citations) {
    try {
      citations = JSON.parse(row.citations);
    } catch {
      citations = null;
    }
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    seq: row.seq,
    turn: row.turn,
    role: row.role,
    content: row.content,
    toolCalls,
    toolCallId: row.tool_call_id,
    citations,
    createdAt: row.created_at,
  };
}
