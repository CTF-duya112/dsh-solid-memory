// 固化记忆存储：SQLite (node:sqlite) + FTS5。
// 两张核心表：
//   memories      —— 人工/模型明确固化的事实、偏好、决策、流程（content 保存完整原文）
//   observations  —— 自动捕获的历史对话片段（用户消息 + 每轮最终助手回复，即“鱼塘”，content 保存完整原文）
// 两张表都有：
//   digest        —— 压缩摘要（默认用于自动召回，控制上下文体积）
//   *_fts         —— FTS5 虚表，索引完整原文的中英文混合分词
//
// 分层记忆：
//   自动召回只注入 digest（压缩摘要 + 引用 M<id>/H<id>）；
//   需要细节时，可用 readOriginal() 读取完整原文（可分段）。

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tokensForIndex, tokensForQuery } from './tokenize.js';

const MAX_MEMORY_CHARS = 200000;
const MAX_OBSERVATION_CHARS = 500000;
export const DEFAULT_DIGEST_CHARS = 180;

function nowMs() {
  return Date.now();
}

/** 以 Asia/Shanghai (UTC+8) 输出 YYYY-MM-DD，用于展示。 */
export function formatDate(ts) {
  if (!Number.isFinite(ts)) return '未知日期';
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function normalizeContent(text, maxChars) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

function contentHash(content) {
  return createHash('sha256').update(content.trim().toLowerCase()).digest('hex');
}

function escapeFtsToken(token) {
  return `"${String(token).replaceAll('"', '""')}"`;
}

function truncateText(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

/**
 * 生成确定性压缩摘要（不调用模型）：
 * 去掉代码块/链接/标题标记后取开头一段，受 maxChars 限制。
 */
export function makeDigest(content, maxChars = DEFAULT_DIGEST_CHARS) {
  const raw = String(content ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  const limit = Math.max(20, Number(maxChars) || DEFAULT_DIGEST_CHARS);
  if (raw.length <= limit) return raw.replace(/\s+/g, ' ').trim();
  let s = raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' [图片] ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) s = raw.replace(/\s+/g, ' ').trim();
  if (s.length <= limit) return s;
  return `${s.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

/** 为长文本生成围绕首个命中词的小窗口摘要。 */
function makeSnippet(content, tokens, maxChars) {
  const flat = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  const lower = flat.toLowerCase();
  let pos = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t);
    if (i >= 0 && (pos < 0 || i < pos)) pos = i;
  }
  if (pos < 0) pos = 0;
  let start = Math.max(0, pos - Math.floor(maxChars * 0.35));
  let end = Math.min(flat.length, start + maxChars);
  start = Math.max(0, end - maxChars);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

function overlapCount(haystackLower, tokens) {
  let n = 0;
  for (const t of tokens) {
    if (haystackLower.includes(t)) n += 1;
  }
  return n;
}

function recencyBoost(ageDays) {
  return 0.08 * Math.exp(-Math.max(0, ageDays) / 45);
}

/** 自动召回片段来源标签化，避免记忆内容里的标签闭合我们的 system-reminder 壳。 */
function escapeReminderClose(text) {
  return String(text).replace(/<\/system-reminder>/gi, '<\\/system-reminder>');
}

/** 解析引用：M12 / H34 / memory:12 / history:34 */
export function parseMemoryRef(ref) {
  const s = String(ref ?? '').trim();
  let m = s.match(/^([mh])\s*#?\s*(\d+)$/i);
  if (m) return { kind: m[1].toLowerCase() === 'm' ? 'memory' : 'history', id: Number(m[2]) };
  m = s.match(/^(memory|history)\s*[:#]?\s*(\d+)$/i);
  if (m) return { kind: m[1].toLowerCase(), id: Number(m[2]) };
  return null;
}

export function refOf(kind, id) {
  return `${kind === 'memory' ? 'M' : 'H'}${id}`;
}

export class SolidMemoryStore {
  /** @param {string} dbPath */
  constructor(dbPath) {
    if (!dbPath || typeof dbPath !== 'string') throw new TypeError('SolidMemoryStore 需要 dbPath');
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    } catch {
      // 某些文件系统不支持 WAL，退回默认日志模式即可。
    }
    this.#migrate();
    this.memoryCountStmt = this.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE active = 1');
    this.observationCountStmt = this.db.prepare('SELECT COUNT(*) AS n FROM observations');
  }

  #ensureColumn(table, column, ddl) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact',
        tags TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        session_id TEXT,
        source_seq INTEGER,
        confidence REAL NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        use_count INTEGER NOT NULL DEFAULT 0,
        content_hash TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
      CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(active, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(tokens, tokenize='unicode61');

      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        cwd TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, seq, role)
      );
      CREATE INDEX IF NOT EXISTS idx_obs_session ON observations(session_id, seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(tokens, tokenize='unicode61');

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);
    this.#ensureColumn('memories', 'digest', "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn('observations', 'digest', "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn('observations', 'full_chars', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('memories', 'digest_source', "TEXT NOT NULL DEFAULT 'local'");
    this.#ensureColumn('memories', 'digest_model', "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn('memories', 'digest_at', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('observations', 'digest_source', "TEXT NOT NULL DEFAULT 'local'");
    this.#ensureColumn('observations', 'digest_model', "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn('observations', 'digest_at', 'INTEGER NOT NULL DEFAULT 0');
    // 为旧数据补摘要（只执行一次，已有摘要的跳过）。
    const updM = this.db.prepare('UPDATE memories SET digest = ? WHERE id = ?');
    for (const row of this.db.prepare("SELECT id, content FROM memories WHERE digest IS NULL OR digest = ''").all()) {
      updM.run(makeDigest(row.content), row.id);
    }
    const updO = this.db.prepare('UPDATE observations SET digest = ?, full_chars = length(content) WHERE id = ?');
    for (const row of this.db.prepare("SELECT id, content FROM observations WHERE digest IS NULL OR digest = '' OR full_chars = 0").all()) {
      updO.run(makeDigest(row.content), row.id);
    }
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  stats() {
    const memories = Number(this.memoryCountStmt.get().n);
    const observations = Number(this.observationCountStmt.get().n);
    const byRole = this.db.prepare('SELECT role, COUNT(*) AS n FROM observations GROUP BY role').all();
    const fullChars = this.db.prepare('SELECT COALESCE(SUM(length(content)), 0) AS n FROM observations').get().n;
    const digestChars = this.db.prepare('SELECT COALESCE(SUM(length(digest)), 0) AS n FROM observations').get().n;
    const memBySource = this.db.prepare("SELECT digest_source AS s, COUNT(*) AS n FROM memories WHERE active = 1 GROUP BY digest_source").all();
    const obsBySource = this.db.prepare('SELECT digest_source AS s, COUNT(*) AS n FROM observations GROUP BY digest_source').all();
    return {
      dbPath: this.dbPath,
      memories,
      observations,
      observationsByRole: Object.fromEntries(byRole.map((r) => [r.role, Number(r.n)])),
      observationsFullChars: Number(fullChars),
      observationsDigestChars: Number(digestChars),
      memoriesByDigestSource: Object.fromEntries(memBySource.map((r) => [r.s, Number(r.n)])),
      observationsByDigestSource: Object.fromEntries(obsBySource.map((r) => [r.s, Number(r.n)])),
      dbBytes: fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0,
    };
  }

  /** 列出尚未被 GLM 压缩的条目，供后台压缩队列/批处理脚本使用。 */
  listPendingCompression({ limit = 20, kind = 'all' } = {}) {
    const n = Math.max(1, Math.min(100000, Number(limit) || 20));
    const out = [];
    if (kind === 'all' || kind === 'memory') {
      for (const r of this.db.prepare("SELECT id, content, kind FROM memories WHERE active = 1 AND digest_source <> 'glm' ORDER BY updated_at DESC LIMIT ?").all(n)) {
        out.push({ kind: 'memory', id: Number(r.id), text: r.content, type: r.kind });
      }
    }
    if (kind === 'all' || kind === 'history') {
      for (const r of this.db.prepare("SELECT id, content, role FROM observations WHERE digest_source <> 'glm' ORDER BY id DESC LIMIT ?").all(n)) {
        out.push({ kind: 'history', id: Number(r.id), text: r.content, role: r.role });
      }
    }
    return out.slice(0, n);
  }

  /** 写入 GLM 生成的语义摘要。 */
  updateDigest(kind, id, digest, { model = 'glm', source = 'glm' } = {}) {
    const clean = String(digest ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    const table = kind === 'history' ? 'observations' : 'memories';
    const res = this.db.prepare(`UPDATE ${table} SET digest = ?, digest_source = ?, digest_model = ?, digest_at = ? WHERE id = ?`).run(clean, source, String(model || ''), nowMs(), Number(id));
    if (kind === 'memory') {
      // 保持字段结构一致（memories 表无 full_chars）
    }
    return Number(res.changes) > 0;
  }

  /** 读取原始行内容（供压缩队列使用）。 */
  getRaw(kind, id) {
    if (kind === 'history') {
      const r = this.db.prepare('SELECT id, content, role, digest_source FROM observations WHERE id = ?').get(Number(id));
      return r ? { kind: 'history', id: Number(r.id), text: r.content, role: r.role } : null;
    }
    const r = this.db.prepare('SELECT id, content, kind, digest_source FROM memories WHERE id = ?').get(Number(id));
    return r ? { kind: 'memory', id: Number(r.id), text: r.content, type: r.kind } : null;
  }

  /**
   * 固化一条记忆。相同内容（忽略大小写/首尾空白）自动去重。
   * content 保存完整原文；digest 为压缩摘要。
   */
  saveMemory({ content, kind = 'fact', tags = [], source = 'manual', sessionId = null, seq = null, confidence = 1, digestChars = DEFAULT_DIGEST_CHARS }) {
    const clean = normalizeContent(content, MAX_MEMORY_CHARS);
    if (!clean) throw new Error('记忆内容为空');
    const digest = makeDigest(clean, digestChars);
    const tagStr = (Array.isArray(tags) ? tags : String(tags ?? '').split(/[,\s]+/))
      .map((t) => String(t).trim().replace(/^#/, ''))
      .filter(Boolean)
      .join(',');
    const ts = nowMs();
    const hash = contentHash(clean);
    const existing = this.db.prepare('SELECT id, active, tags FROM memories WHERE content_hash = ?').get(hash);
    if (existing) {
      const mergedTags = tagStr || existing.tags || '';
      this.db.prepare("UPDATE memories SET active = 1, updated_at = ?, tags = ?, kind = ?, confidence = ?, source = ?, digest = ?, digest_source = 'local', digest_model = '', digest_at = 0 WHERE id = ?")
        .run(ts, mergedTags, kind || 'fact', Number(confidence) || 1, source, digest, existing.id);
      this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(existing.id);
      this.db.prepare('INSERT INTO memories_fts(rowid, tokens) VALUES (?, ?)')
        .run(existing.id, tokensForIndex(`${clean} ${mergedTags}`).join(' '));
      return { id: Number(existing.id), deduped: true };
    }
    const res = this.db.prepare(`
      INSERT INTO memories (content, digest, kind, tags, source, session_id, source_seq, confidence, active, created_at, updated_at, content_hash, digest_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'local')
    `).run(clean, digest, kind || 'fact', tagStr, source, sessionId, seq, Number(confidence) || 1, ts, ts, hash);
    const id = Number(res.lastInsertRowid);
    this.db.prepare('INSERT INTO memories_fts(rowid, tokens) VALUES (?, ?)')
      .run(id, tokensForIndex(`${clean} ${tagStr}`).join(' '));
    return { id, deduped: false };
  }

  /** 软删除一条固化记忆，并移除其 FTS 索引。 */
  forgetMemory(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) return false;
    const res = this.db.prepare('UPDATE memories SET active = 0, updated_at = ? WHERE id = ? AND active = 1').run(nowMs(), numId);
    this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(numId);
    return Number(res.changes) > 0;
  }

  /** 列出最近的固化记忆（支持关键词过滤）。 */
  listMemories({ query = '', limit = 20 } = {}) {
    const n = Math.max(1, Math.min(100, Number(limit) || 20));
    const q = String(query ?? '').trim();
    if (q) {
      const rows = this.#searchMemoryRows(tokensForQuery(q), 50);
      return rows.slice(0, n).map((r) => this.#memoryRowToItem(r, tokensForQuery(q)));
    }
    const rows = this.db.prepare('SELECT id, content, digest, kind, tags, source, created_at, updated_at, use_count FROM memories WHERE active = 1 ORDER BY updated_at DESC LIMIT ?').all(n);
    return rows.map((r) => ({ ...r, digest: r.digest || makeDigest(r.content) }));
  }

  /**
   * 自动捕获一条历史对话片段。相同 (sessionId, seq, role) 幂等跳过；
   * 若已有记录内容更短（例如旧版 8000 字符截断），用更完整的原文刷新并重建索引。
   * @returns {boolean} 是否新插入或刷新
   */
  addObservation({ sessionId, seq, role, content, cwd = null, createdAt = nowMs() }) {
    const sid = String(sessionId ?? '').trim();
    const clean = normalizeContent(content, MAX_OBSERVATION_CHARS);
    if (!sid || !clean || !role) return false;
    const numSeq = Number(seq) || 0;
    const existing = this.db.prepare('SELECT id, content FROM observations WHERE session_id = ? AND seq = ? AND role = ?').get(sid, numSeq, role);
    if (existing) {
      if (clean.length <= String(existing.content ?? '').length) return false;
      const ts = Number(createdAt) || nowMs();
      this.db.prepare("UPDATE observations SET content = ?, digest = ?, digest_source = 'local', digest_model = '', digest_at = 0, full_chars = ?, cwd = COALESCE(?, cwd), created_at = ? WHERE id = ?")
        .run(clean, makeDigest(clean), clean.length, cwd, ts, existing.id);
      this.db.prepare('DELETE FROM observations_fts WHERE rowid = ?').run(existing.id);
      this.db.prepare('INSERT INTO observations_fts(rowid, tokens) VALUES (?, ?)').run(existing.id, tokensForIndex(clean).join(' '));
      return true;
    }
    const ts = Number(createdAt) || nowMs();
    const res = this.db.prepare(`
      INSERT INTO observations (session_id, seq, role, content, digest, full_chars, cwd, created_at, digest_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local')
    `).run(sid, numSeq, role, clean, makeDigest(clean), clean.length, cwd, ts);
    const id = Number(res.lastInsertRowid);
    this.db.prepare('INSERT INTO observations_fts(rowid, tokens) VALUES (?, ?)').run(id, tokensForIndex(clean).join(' '));
    return true;
  }

  #searchMemoryRows(tokens, limit = 40) {
    if (tokens.length === 0) return [];
    const match = tokens.map(escapeFtsToken).join(' OR ');
    const rows = this.db.prepare(`
      SELECT m.id, m.content, m.digest, m.digest_source, m.kind, m.tags, m.source, m.session_id, m.source_seq, m.created_at, m.updated_at, m.use_count,
             bm25(memories_fts) AS rank
      FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
      WHERE memories_fts MATCH ? AND m.active = 1
      ORDER BY rank LIMIT 100
    `).all(match);
    return rows.slice(0, limit);
  }

  #searchObservationRows(tokens, limit = 80, excludeSessionId = null) {
    if (tokens.length === 0) return [];
    const match = tokens.map(escapeFtsToken).join(' OR ');
    let rows;
    if (excludeSessionId) {
      rows = this.db.prepare(`
        SELECT o.id, o.session_id, o.seq, o.role, o.content, o.digest, o.digest_source, o.cwd, o.created_at,
               bm25(observations_fts) AS rank
        FROM observations_fts JOIN observations o ON o.id = observations_fts.rowid
        WHERE observations_fts MATCH ? AND o.session_id <> ?
        ORDER BY rank LIMIT 200
      `).all(match, excludeSessionId);
    } else {
      rows = this.db.prepare(`
        SELECT o.id, o.session_id, o.seq, o.role, o.content, o.digest, o.digest_source, o.cwd, o.created_at,
               bm25(observations_fts) AS rank
        FROM observations_fts JOIN observations o ON o.id = observations_fts.rowid
        WHERE observations_fts MATCH ?
        ORDER BY rank LIMIT 200
      `).all(match);
    }
    return rows.slice(0, limit);
  }

  #memoryRowToItem(row, tokens) {
    const digest = row.digest || makeDigest(row.content);
    return {
      kind: 'memory',
      ref: refOf('memory', row.id),
      id: Number(row.id),
      content: row.content,
      type: row.kind,
      tags: row.tags,
      date: formatDate(Number(row.updated_at || row.created_at)),
      score: 0,
      fullChars: String(row.content ?? '').length,
      digestChars: digest.length,
      snippet: makeSnippet(digest, tokens, 360),
    };
  }

  /** 计算用于自动召回的压缩摘要片段。 */
  #compressedSnippet(row, tokens, maxItemChars) {
    const digest = row.digest || makeDigest(row.content);
    const lowerDigest = digest.toLowerCase();
    const hitInDigest = tokens.some((t) => lowerDigest.includes(t));
    return {
      snippet: hitInDigest ? makeSnippet(digest, tokens, maxItemChars) : makeSnippet(row.content, tokens, maxItemChars),
      digestChars: digest.length,
      fullChars: String(row.content ?? '').length,
    };
  }

  /**
   * 本地 FTS 初筛：返回按本地分数排序的候选条目（不写使用计数、不截断到 maxItems）。
   * 供 GLM 智能筛查在候选池上重排序；也供 recall() 直接打包。
   */
  collectCandidates(query, { excludeSessionId = null, includeCurated = true, maxItemChars = 280 } = {}) {
    const tokens = tokensForQuery(query);
    const out = { query: String(query ?? ''), tokens, candidates: [] };
    if (tokens.length === 0) return out;
    const now = nowMs();
    const candidates = [];

    if (includeCurated) {
      for (const row of this.#searchMemoryRows(tokens, 60)) {
        const lower = `${row.content} ${row.tags}`.toLowerCase();
        const overlap = overlapCount(lower, tokens);
        if (overlap === 0) continue;
        const coverage = overlap / Math.min(tokens.length, 8);
        const ageDays = (now - Number(row.updated_at || row.created_at)) / 86400000;
        const score = 1.0 * (0.45 + coverage) + recencyBoost(ageDays);
        const comp = this.#compressedSnippet(row, tokens, maxItemChars);
        candidates.push({
          kind: 'memory',
          ref: refOf('memory', row.id),
          id: Number(row.id),
          type: row.kind,
          tags: row.tags,
          source: row.source,
          digestSource: row.digest_source || 'local',
          date: formatDate(Number(row.updated_at || row.created_at)),
          score,
          overlap,
          ...comp,
          digestText: row.digest || makeDigest(row.content),
        });
      }
    }

    for (const row of this.#searchObservationRows(tokens, 120, excludeSessionId)) {
      const lower = row.content.toLowerCase();
      const overlap = overlapCount(lower, tokens);
      if (overlap === 0) continue;
      const coverage = overlap / Math.min(tokens.length, 8);
      const ageDays = (now - Number(row.created_at)) / 86400000;
      const base = row.role === 'user' ? 0.72 : 0.6;
      const score = base * (0.45 + coverage) + recencyBoost(ageDays);
      const comp = this.#compressedSnippet(row, tokens, maxItemChars);
      candidates.push({
        kind: 'history',
        ref: refOf('history', row.id),
        id: Number(row.id),
        role: row.role,
        sessionId: row.session_id,
        seq: Number(row.seq),
        digestSource: row.digest_source || 'local',
        date: formatDate(Number(row.created_at)),
        score,
        overlap,
        ...comp,
        digestText: row.digest || makeDigest(row.content),
      });
    }

    candidates.sort((a, b) => b.score - a.score || b.overlap - a.overlap);
    out.candidates = candidates;
    return out;
  }

  /**
   * 按给定顺序（已排好名次）打包召回结果：应用 maxItems / maxChars / minScore 预算，并记录使用次数。
   */
  packRecall(query, tokens, ranked, opts = {}) {
    const result = { query: String(query ?? ''), tokens: Array.isArray(tokens) ? tokens : [], items: [], totalChars: 0 };
    const maxItems = Math.max(1, Math.min(20, Number(opts.maxItems) || 5));
    const maxChars = Math.max(80, Math.min(12000, Number(opts.maxChars) || 1000));
    const minScore = Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : 0.55;
    let used = 0;
    for (const c of ranked) {
      if (result.items.length >= maxItems) break;
      if (c.score < minScore) continue;
      let snippet = c.snippet;
      const overhead = 40;
      if (used + snippet.length + overhead > maxChars) {
        if (result.items.length > 0) break;
        const remain = Math.max(20, maxChars - overhead);
        snippet = truncateText(snippet, remain);
      }
      if (!snippet) continue;
      const item = { ...c, snippet };
      result.items.push(item);
      result.totalChars += snippet.length + overhead;
      used += snippet.length + overhead;
    }

    // 标记使用过的固化记忆。
    const ts = nowMs();
    for (const item of result.items) {
      if (item.kind === 'memory') {
        this.db.prepare('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(ts, item.id);
      }
    }
    return result;
  }

  /**
   * 检索记忆（固化记忆 + 历史对话片段），返回压缩摘要条目。
   * 条目带 ref（M<id>/H<id>），完整原文不在此返回，需用 readOriginal() 读取。
   * @param {string} query
   * @param {{maxItems?:number,maxChars?:number,maxItemChars?:number,minScore?:number,excludeSessionId?:string|null,includeCurated?:boolean}} opts
   */
  recall(query, opts = {}) {
    const maxItemChars = Math.max(40, Math.min(4000, Number(opts.maxItemChars) || Math.min(360, Number(opts.maxChars) || 1000)));
    const { query: q, tokens, candidates } = this.collectCandidates(query, {
      excludeSessionId: opts.excludeSessionId || null,
      includeCurated: opts.includeCurated !== false,
      maxItemChars,
    });
    return this.packRecall(q, tokens, candidates, opts);
  }

  /**
   * 读取完整原文（可按 offset/maxChars 分段）。
   * ref 支持 M12 / H34 / memory:12 / history:34 或 { kind, id }。
   */
  readOriginal(ref, { offset = 0, maxChars = 0 } = {}) {
    const parsed = typeof ref === 'string' ? parseMemoryRef(ref) : ref;
    if (!parsed || !Number.isInteger(Number(parsed.id)) || Number(parsed.id) <= 0) {
      return { ok: false, error: `无法解析引用 "${String(ref)}"；格式应为 M<id>（固化记忆）或 H<id>（历史片段）。` };
    }
    const kind = parsed.kind === 'history' ? 'history' : 'memory';
    const id = Number(parsed.id);
    let row;
    if (kind === 'memory') {
      row = this.db.prepare('SELECT id, content, digest, kind, tags, source, created_at, updated_at, active FROM memories WHERE id = ?').get(id);
    } else {
      row = this.db.prepare('SELECT id, content, digest, session_id, seq, role, cwd, created_at FROM observations WHERE id = ?').get(id);
    }
    if (!row) return { ok: false, error: `未找到${kind === 'memory' ? '固化记忆' : '历史片段'} #${id}。` };
    const content = String(row.content ?? '');
    const totalChars = content.length;
    const start = Math.max(0, Math.min(totalChars, Math.floor(Number(offset) || 0)));
    const limitNum = Math.floor(Number(maxChars) || 0);
    const end = limitNum > 0 ? Math.min(totalChars, start + limitNum) : totalChars;
    const slice = content.slice(start, end);
    const nextOffset = end < totalChars ? end : null;
    if (kind === 'memory') {
      this.db.prepare('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?').run(nowMs(), id);
    }
    return {
      ok: true,
      kind,
      id,
      ref: refOf(kind, id),
      content: slice,
      totalChars,
      offset: start,
      returnedChars: slice.length,
      truncated: start > 0 || end < totalChars,
      nextOffset,
      meta: kind === 'memory'
        ? { type: row.kind, tags: row.tags, source: row.source, active: Number(row.active) === 1, date: formatDate(Number(row.updated_at || row.created_at)), digestChars: String(row.digest || '').length }
        : { role: row.role, sessionId: row.session_id, seq: Number(row.seq), date: formatDate(Number(row.created_at)), digestChars: String(row.digest || '').length },
    };
  }

  /** 供工具调用：输出可读的检索结果文本（压缩摘要 + 引用）。 */
  formatRecallResult(result, { maxSnippetChars = 400 } = {}) {
    if (!result.items.length) {
      return result.tokens.length === 0 ? '（查询词过短或全是停用词，未检索记忆）' : '未找到相关记忆。';
    }
    const lines = [];
    for (const it of result.items) {
      const score = it.score.toFixed(2);
      if (it.kind === 'memory') {
        lines.push(`[固化记忆 #${it.id} | 引用 ${it.ref} | 类型:${it.type} | ${it.date} | 相关度:${score}${it.tags ? ` | 标签:${it.tags}` : ''}]\n${truncateText(it.snippet, maxSnippetChars)}`);
      } else {
        lines.push(`[历史对话 H#${it.id} | 引用 ${it.ref} | ${it.date} | ${it.role} | 相关度:${score}]\n${truncateText(it.snippet, maxSnippetChars)}`);
      }
    }
    if (result.screened === true) lines.push('（以上结果已由 GLM 语义筛查并按相关度重排；source=glm-screen）');
    return lines.join('\n\n');
  }
}

/** 把召回结果打包成注入上下文的 system-reminder 文本（默认只含压缩摘要）。 */
export function formatRecallBlock(result, { expanded = [], note = '' } = {}) {
  if (!result.items.length && expanded.length === 0) return '';
  const lines = [
    '[solid-memory 固化记忆自动召回] 以下条目按相关度排序，默认只提供压缩摘要；它们可能过时或不完整，仅作参考，若与用户当前说法或最新情况冲突，以当前为准。',
    '需要详细信息时：调用 solid_memory_read 工具并传 ref（如 M1 / H42）即可读取完整原文，DSH 会把原文注入上下文；或在 solid_memory_search 中传 detail=true 直接获取原文。',
  ];
  for (const it of result.items) {
    if (it.kind === 'memory') {
      lines.push(`- [固化记忆 #${it.id} | ref=${it.ref} | ${it.date}${it.tags ? ` | 标签:${it.tags}` : ''}] ${it.snippet}（原文 ${it.fullChars} 字符，摘要 ${it.digestChars} 字符）`);
    } else {
      lines.push(`- [历史会话片段 | ref=${it.ref} | ${it.date} | ${it.role}] ${it.snippet}（原文 ${it.fullChars} 字符，摘要 ${it.digestChars} 字符）`);
    }
  }
  if (expanded.length > 0) {
    lines.push('');
    lines.push('[已自动展开以下完整原文] 以下为命中的原始完整记忆内容（可能较长）：');
    for (const ex of expanded) {
      const meta = ex.meta;
      const head = ex.kind === 'memory'
        ? `=== 固化记忆 ${ex.ref}（#${ex.id}，${meta.date}${meta.tags ? `，标签:${meta.tags}` : ''}）原文 ===`
        : `=== 历史会话片段 ${ex.ref}（#${ex.id}，${meta.date}，${meta.role}）原文 ===`;
      const tail = ex.truncated ? `\n…（原文共 ${ex.totalChars} 字符，此处显示 ${ex.offset + 1}-${ex.offset + ex.returnedChars}，可调用 solid_memory_read(ref="${ex.ref}", offset=${ex.nextOffset}) 继续读取）` : '';
      lines.push(head);
      lines.push(ex.content);
      lines.push(tail || '=== 原文结束 ===');
    }
  }
  if (note) lines.push(note);
  return `<system-reminder>\n${escapeReminderClose(lines.join('\n'))}\n</system-reminder>`;
}
