/**
 * SQLite + FTS5 存储层。
 *
 * 三张表：
 *   documents      —— 文档元数据（id/title/knowledge_base/source/page 数）
 *   chunks         —— 切分后的片段（doc_id 关联、段落索引、向量 BLOB）
 *   chunks_fts     —— FTS5 虚拟表（BM25 全文检索，内容与 chunks 联动）
 *
 * 向量：4096 维 float32 序列化成 BLOB 存 chunks.embedding，检索时读出应用层算余弦。
 * 这是 SQLite 无原生向量插件的折中，小规模（1万片段内）性能可接受。
 */

import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import type { ChunkType } from './chunker/types';

export interface ChunkRecord {
  id: string;
  docId: string;
  title: string;
  knowledgeBase: string;
  section: string | null;
  /** 完整章节路径（多级标题，如 ["第三章 财务制度", "3.2 差旅报销"]） */
  sectionPath: string[] | null;
  page: number | null;
  chunkIndex: number;
  content: string;
  /** 原始文本（用于引用和证据验证） */
  rawContent?: string;
  /** 检索文本（用于 BM25 和 Embedding 检索） */
  retrievalText?: string;
  /** 知识单元类型 */
  chunkType?: ChunkType;
  /** 父级节点 ID */
  parentId?: string | null;
  /** 章节节点 ID */
  sectionId?: string | null;
  /** 前驱 Chunk ID */
  prevId?: string | null;
  /** 后继 Chunk ID */
  nextId?: string | null;
  /** 估算 Token 数 */
  tokenCount?: number;
  /** 扩展元数据 */
  metadata?: Record<string, unknown>;
  embedding: Float32Array;
}

/** BM25 预热只需要的轻量元数据，不读取 embedding BLOB。 */
export interface ChunkMetadata {
  id: string;
  knowledgeBase: string;
  sectionPath: string[] | null;
}

export interface DocRecord {
  id: string;
  title: string;
  knowledgeBase: string;
  source: string;
  totalChunks: number;
  createdAt: string;
  /** 内容指纹（sha256(markdown)），同内容去重用 */
  contentHash: string | null;
  /** 版本号：同 title+knowledge_base 重新上传（内容变化）时 +1，docId 保持不变 */
  version: number;
}

const EMBEDDING_DIM = 4096; // Qwen3-Embedding-8B

/** float32[] ↔ BLOB */
function toBlob(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}
function fromBlob(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

export class SQLiteStore {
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
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        knowledge_base TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        total_chunks INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        section TEXT,
        section_path TEXT,
        page INTEGER,
        content TEXT NOT NULL,
        raw_content TEXT,
        retrieval_text TEXT,
        chunk_type TEXT,
        parent_id TEXT,
        section_id TEXT,
        prev_id TEXT,
        next_id TEXT,
        token_count INTEGER,
        metadata TEXT,
        embedding BLOB NOT NULL
      );
    `);

    // 必须在建索引和虚拟表前执行迁移，确保老数据库补齐 parent_id / section_id 等列
    this.migrate();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_parent ON chunks(parent_id);
      CREATE INDEX IF NOT EXISTS idx_chunks_section ON chunks(section_id);

      -- FTS5 虚拟表：BM25 全文检索
      -- 两个表，两种 tokenizer，互补中文匹配：
      --   chunks_fts_uni  unicode61（按空格/标点分词）→ 匹配 2 字整词（"故障""年假"）
      --   chunks_fts_tri  trigram（3-gram）→ 匹配任意子串（"故障代码"长词、无空格）
      -- 查询时两表都查，取并集，覆盖中文整词 + 子串两种需求
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts_uni USING fts5(
        content,
        content='chunks', content_rowid='rowid',
        tokenize='unicode61'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts_tri USING fts5(
        content,
        content='chunks', content_rowid='rowid',
        tokenize='trigram'
      );

      -- 触发器：chunks 增删改时同步两 FTS 表（优先同步检索专用文本）
      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts_uni(rowid, content) VALUES (new.rowid, COALESCE(new.retrieval_text, new.content));
        INSERT INTO chunks_fts_tri(rowid, content) VALUES (new.rowid, COALESCE(new.retrieval_text, new.content));
      END;
      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts_uni(chunks_fts_uni, rowid, content) VALUES('delete', old.rowid, COALESCE(old.retrieval_text, old.content));
        INSERT INTO chunks_fts_tri(chunks_fts_tri, rowid, content) VALUES('delete', old.rowid, COALESCE(old.retrieval_text, old.content));
      END;
      CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
        INSERT INTO chunks_fts_uni(chunks_fts_uni, rowid, content) VALUES('delete', old.rowid, COALESCE(old.retrieval_text, old.content));
        INSERT INTO chunks_fts_tri(chunks_fts_tri, rowid, content) VALUES('delete', old.rowid, COALESCE(old.retrieval_text, old.content));
        INSERT INTO chunks_fts_uni(rowid, content) VALUES (new.rowid, COALESCE(new.retrieval_text, new.content));
        INSERT INTO chunks_fts_tri(rowid, content) VALUES (new.rowid, COALESCE(new.retrieval_text, new.content));
      END;
    `);
  }

  /** 轻量迁移：CREATE TABLE IF NOT EXISTS 不会更新已存在的老表，后加的列在这里补齐 */
  private migrate(): void {
    const docCols = new Set(
      (this.db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!docCols.has('content_hash')) {
      this.db.exec('ALTER TABLE documents ADD COLUMN content_hash TEXT');
    }
    if (!docCols.has('version')) {
      this.db.exec("ALTER TABLE documents ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
    }

    const chunkCols = new Set(
      (this.db.prepare('PRAGMA table_info(chunks)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!chunkCols.has('raw_content')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN raw_content TEXT');
    }
    if (!chunkCols.has('retrieval_text')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN retrieval_text TEXT');
    }
    if (!chunkCols.has('chunk_type')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN chunk_type TEXT');
    }
    if (!chunkCols.has('parent_id')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN parent_id TEXT');
    }
    if (!chunkCols.has('section_id')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN section_id TEXT');
    }
    if (!chunkCols.has('prev_id')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN prev_id TEXT');
    }
    if (!chunkCols.has('next_id')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN next_id TEXT');
    }
    if (!chunkCols.has('token_count')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN token_count INTEGER');
    }
    if (!chunkCols.has('metadata')) {
      this.db.exec('ALTER TABLE chunks ADD COLUMN metadata TEXT');
    }
  }

  /** 插入文档 + 其所有 chunk（事务） */
  insertDocument(doc: DocRecord, chunks: ChunkRecord[]): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO documents (id, title, knowledge_base, source, total_chunks, content_hash, version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(doc.id, doc.title, doc.knowledgeBase, doc.source, chunks.length, doc.contentHash, doc.version, doc.createdAt);

      const stmt = this.db.prepare(
        `INSERT INTO chunks (id, doc_id, chunk_index, section, section_path, page, content, raw_content, retrieval_text, chunk_type, parent_id, section_id, prev_id, next_id, token_count, metadata, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of chunks) {
        stmt.run(
          c.id,
          c.docId,
          c.chunkIndex,
          c.section,
          c.sectionPath ? JSON.stringify(c.sectionPath) : null,
          c.page,
          c.content,
          c.rawContent ?? c.content,
          c.retrievalText ?? c.content,
          c.chunkType ?? 'paragraph',
          c.parentId ?? null,
          c.sectionId ?? null,
          c.prevId ?? null,
          c.nextId ?? null,
          c.tokenCount ?? null,
          c.metadata ? JSON.stringify(c.metadata) : null,
          toBlob(c.embedding),
        );
      }
    });
    tx();
  }

  /** 替换文档（同 id 原子换内容 + 版本 +1）：删除旧 chunks/FTS，写入新 chunks */
  replaceDocument(doc: DocRecord, chunks: ChunkRecord[]): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE documents SET source = ?, total_chunks = ?, content_hash = ?, version = ?, created_at = ?
           WHERE id = ?`,
        )
        .run(doc.source, chunks.length, doc.contentHash, doc.version, doc.createdAt, doc.id);
      this.db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(doc.id);
      const stmt = this.db.prepare(
        `INSERT INTO chunks (id, doc_id, chunk_index, section, section_path, page, content, raw_content, retrieval_text, chunk_type, parent_id, section_id, prev_id, next_id, token_count, metadata, embedding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of chunks) {
        stmt.run(
          c.id,
          c.docId,
          c.chunkIndex,
          c.section,
          c.sectionPath ? JSON.stringify(c.sectionPath) : null,
          c.page,
          c.content,
          c.rawContent ?? c.content,
          c.retrievalText ?? c.content,
          c.chunkType ?? 'paragraph',
          c.parentId ?? null,
          c.sectionId ?? null,
          c.prevId ?? null,
          c.nextId ?? null,
          c.tokenCount ?? null,
          c.metadata ? JSON.stringify(c.metadata) : null,
          toBlob(c.embedding),
        );
      }
    });
    tx();
  }

  /** 按内容指纹查文档（同内容去重） */
  findDocumentByHash(contentHash: string): DocRecord | null {
    const row = this.db
      .prepare('SELECT * FROM documents WHERE content_hash = ? ORDER BY version DESC LIMIT 1')
      .get(contentHash) as DocRecordRow | undefined;
    return row ? mapDoc(row) : null;
  }

  /** 按标题 + 知识库查文档（同文档更新替换），取最新版本 */
  findDocumentByTitle(title: string, knowledgeBase: string): DocRecord | null {
    const row = this.db
      .prepare('SELECT * FROM documents WHERE title = ? AND knowledge_base = ? ORDER BY version DESC LIMIT 1')
      .get(title, knowledgeBase) as DocRecordRow | undefined;
    return row ? mapDoc(row) : null;
  }

  /** 删除文档（级联删 chunks + FTS） */
  deleteDocument(docId: string): void {
    this.db.prepare('DELETE FROM documents WHERE id = ?').run(docId);
  }

  getDocument(docId: string): DocRecord | null {
    const row = this.db
      .prepare('SELECT * FROM documents WHERE id = ?')
      .get(docId) as DocRecordRow | undefined;
    return row ? mapDoc(row) : null;
  }

  listDocuments(): DocRecord[] {
    const rows = this.db.prepare('SELECT * FROM documents ORDER BY created_at DESC').all() as DocRecordRow[];
    return rows.map(mapDoc);
  }

  /** 按 doc_id 取全部 chunk（含向量，供检索用） */
  getChunksByDoc(docId: string): ChunkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, d.title, d.knowledge_base
         FROM chunks c JOIN documents d ON d.id = c.doc_id
         WHERE c.doc_id = ? ORDER BY c.chunk_index`,
      )
      .all(docId) as ChunkRow[];
    return rows.map(mapChunk);
  }

  /** 按 chunk ID 获取单个 chunk 详情 */
  getChunkById(chunkId: string): ChunkRecord | null {
    const row = this.db
      .prepare(
        `SELECT c.*, d.title, d.knowledge_base
         FROM chunks c JOIN documents d ON d.id = c.doc_id
         WHERE c.id = ? LIMIT 1`,
      )
      .get(chunkId) as ChunkRow | undefined;
    return row ? mapChunk(row) : null;
  }

  /** 批量按 chunk ID 获取 chunk 详情（用于 Parent/Section 上下文恢复） */
  getChunksByIds(chunkIds: string[]): ChunkRecord[] {
    if (!chunkIds.length) return [];
    const placeholders = chunkIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT c.*, d.title, d.knowledge_base
         FROM chunks c JOIN documents d ON d.id = c.doc_id
         WHERE c.id IN (${placeholders})`,
      )
      .all(...chunkIds) as ChunkRow[];
    return rows.map(mapChunk);
  }

  /** 按 section_id 获取同章节的所有 chunk */
  getChunksBySection(docId: string, sectionId: string): ChunkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, d.title, d.knowledge_base
         FROM chunks c JOIN documents d ON d.id = c.doc_id
         WHERE c.doc_id = ? AND c.section_id = ?
         ORDER BY c.chunk_index`,
      )
      .all(docId, sectionId) as ChunkRow[];
    return rows.map(mapChunk);
  }

  /** 全部 chunk（大表：慎用，仅测试/重建用） */
  getAllChunks(): ChunkRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, d.title, d.knowledge_base
         FROM chunks c JOIN documents d ON d.id = c.doc_id`,
      )
      .all() as ChunkRow[];
    return rows.map(mapChunk);
  }

  /** 全部 chunk 的过滤元数据（BM25 预热用，避免读取所有向量）。 */
  getAllChunkMetadata(): ChunkMetadata[] {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.section_path, d.knowledge_base
         FROM chunks c JOIN documents d ON d.id = c.doc_id`,
      )
      .all() as { id: string; section_path: string | null; knowledge_base: string }[];
    return rows.map((row) => ({
      id: row.id,
      knowledgeBase: row.knowledge_base,
      sectionPath: parseSectionPath(row.section_path),
    }));
  }

  countChunks(): number {
    const row = this.db.prepare('SELECT COUNT(*) as n FROM chunks').get() as { n: number };
    return row.n;
  }

  /** FTS5 BM25 检索：按相关度取 top-k（两表并集） */
  searchFts(query: string, topK: number): { chunkId: string; score: number }[] {
    // 中文查询无空格：直接 MATCH 会 AND 语义（所有词必须出现），导致长查询失败。
    // 策略：中英文混合查询切词后用 OR 语义匹配。
    //   英文：按空格/标点切整词（"X200" "E1"）
    //   中文：按 2-gram 切（"年假有几天" → "年假" "假有" "有几" "几天"），
    //         覆盖 2 字词（uni 表）和任意子串（tri 表）
    const tokens = splitQueryTokens(query);
    if (!tokens.length) return [];
    const matchQuery = tokens.map((t) => `"${t}"`).join(' OR ');

    // 两表分别查，取并集（trigram 表查 2 字词会抛错，捕获降级）
    const results = new Map<string, number>(); // chunkId -> score
    const tables = ['chunks_fts_uni', 'chunks_fts_tri'] as const;
    for (const table of tables) {
      try {
        const rows = this.db
          .prepare(
            `SELECT c.id AS chunk_id, -bm25(${table}) AS score
             FROM ${table} JOIN chunks c ON c.rowid = ${table}.rowid
             WHERE ${table} MATCH ?
             ORDER BY score DESC LIMIT ?`,
          )
          .all(matchQuery, topK * 2) as { chunk_id: string; score: number }[];
        for (const r of rows) {
          const cur = results.get(r.chunk_id) ?? 0;
          if (r.score > cur) results.set(r.chunk_id, r.score);
        }
      } catch (err) {
        // trigram 下过短查询会抛错，忽略
        console.warn(`[fts] ${table} MATCH 失败: ${matchQuery} — ${(err as Error).message}`);
      }
    }

    return [...results.entries()]
      .map(([chunkId, score]) => ({ chunkId, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  close(): void {
    this.db.close();
  }
}

// ---------- 行映射 ----------

/** 查询切词：英文整词 + 中文 3-gram（trigram 表可命中任意子串） */
function splitQueryTokens(query: string): string[] {
  const tokens: string[] = [];
  // 英文/数字整词（X200、E1、Wi-Fi）
  for (const m of query.matchAll(/[A-Za-z0-9][A-Za-z0-9-]*/g)) {
    tokens.push(m[0]);
  }
  // 中文 3-gram（相邻三字为一个 token）。
  // 实测：unicode61 把连续中文整段当一个 token（"售后"匹配不到"极光科技售后常见问题"），
  // trigram 表按 3 字子串索引——所以 3-gram 才是能命中 FTS 的最小单位，2-gram 两表都查不到。
  // 查询只剩 2 个汉字时（如"报销"），3-gram 造不出来，补一个 2-gram 尝试 uni 表的界定词。
  const han = query.replace(/[A-Za-z0-9\s，。！？；：、（）"'\-]/g, '');
  if (han.length === 2) {
    tokens.push(han);
  } else {
    for (let i = 0; i < han.length - 2; i++) {
      tokens.push(han.slice(i, i + 3));
    }
  }
  // 上限保护：超长查询的 OR 列表过大拖慢 FTS（按出现顺序截断）
  return [...new Set(tokens)].slice(0, 32);
}

interface DocRecordRow {
  id: string;
  title: string;
  knowledge_base: string;
  source: string;
  total_chunks: number;
  content_hash: string | null;
  version: number;
  created_at: string;
}
interface ChunkRow {
  id: string;
  doc_id: string;
  chunk_index: number;
  section: string | null;
  section_path: string | null;
  page: number | null;
  content: string;
  raw_content?: string | null;
  retrieval_text?: string | null;
  chunk_type?: string | null;
  parent_id?: string | null;
  section_id?: string | null;
  prev_id?: string | null;
  next_id?: string | null;
  token_count?: number | null;
  metadata?: string | null;
  embedding: Buffer;
  title?: string; // JOIN documents 注入
  knowledge_base?: string; // JOIN documents 注入
}

function mapDoc(row: DocRecordRow): DocRecord {
  return {
    id: row.id,
    title: row.title,
    knowledgeBase: row.knowledge_base,
    source: row.source,
    totalChunks: row.total_chunks,
    createdAt: row.created_at,
    contentHash: row.content_hash ?? null,
    version: row.version ?? 1,
  };
}

function mapChunk(row: ChunkRow): ChunkRecord {
  return {
    id: row.id,
    docId: row.doc_id,
    title: row.title ?? '',
    knowledgeBase: row.knowledge_base ?? '',
    section: row.section,
    sectionPath: parseSectionPath(row.section_path),
    page: row.page,
    chunkIndex: row.chunk_index,
    content: row.content,
    rawContent: row.raw_content ?? row.content,
    retrievalText: row.retrieval_text ?? row.content,
    chunkType: (row.chunk_type as ChunkType) ?? 'paragraph',
    parentId: row.parent_id ?? null,
    sectionId: row.section_id ?? null,
    prevId: row.prev_id ?? null,
    nextId: row.next_id ?? null,
    tokenCount: row.token_count ?? undefined,
    metadata: parseMetadata(row.metadata),
    embedding: fromBlob(row.embedding),
  };
}

function parseSectionPath(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    /* 损坏的 JSON，忽略 */
    return null;
  }
}

function parseMetadata(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

