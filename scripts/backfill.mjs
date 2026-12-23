#!/usr/bin/env node
// 存量会话回填：扫描 DSH sessions 目录下的 session.v4.jsonl.zstd（多 zstd 帧拼接），
// 提取真实用户消息（source.kind === 'user'）和每轮最终助手回复，写入 observations 表。
// 幂等：相同 (session_id, seq, role) 会自动跳过，可反复运行。
//
// 用法：
//   node scripts/backfill.mjs [--db <path>] [--sessions <dir>] [--no-assistant] [--quiet]

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { SolidMemoryStore } from '../lib/store.js';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function parseArgs(argv) {
  const opts = {
    db: path.resolve(process.cwd(), 'memory', 'solid-memory.db'),
    sessions: path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'sessions'),
    assistant: true,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db' && argv[i + 1]) { opts.db = path.resolve(argv[++i]); }
    else if (a === '--sessions' && argv[i + 1]) { opts.sessions = path.resolve(argv[++i]); }
    else if (a === '--no-assistant') { opts.assistant = false; }
    else if (a === '--quiet') { opts.quiet = true; }
    else if (a === '--help' || a === '-h') {
      console.log('用法: node scripts/backfill.mjs [--db <path>] [--sessions <dir>] [--no-assistant] [--quiet]');
      process.exit(0);
    }
  }
  return opts;
}

function listSessionFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && /^session.*\.jsonl\.zstd$/i.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 逐帧解压：DSH 的会话文件由多个独立 zstd 帧追加而成。 */
function decodeMultiFrameZstd(file) {
  const buf = fs.readFileSync(file);
  const positions = [];
  let pos = 0;
  while (true) {
    const i = buf.indexOf(ZSTD_MAGIC, pos);
    if (i < 0) break;
    positions.push(i);
    pos = i + 4;
  }
  if (positions.length === 0) return { text: '', frames: 0, failedFrames: 0 };
  const chunks = [];
  let failed = 0;
  for (let k = 0; k < positions.length; k += 1) {
    const end = k + 1 < positions.length ? positions[k + 1] : buf.length;
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(positions[k], end)));
    } catch {
      failed += 1;
    }
  }
  return { text: Buffer.concat(chunks).toString('utf8'), frames: positions.length, failedFrames: failed };
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text') return String(part.text ?? '');
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && content.type === 'text') return String(content.text ?? '');
  return '';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.sessions)) {
    console.error(`sessions 目录不存在: ${opts.sessions}`);
    process.exit(1);
  }
  const store = new SolidMemoryStore(opts.db);
  const files = listSessionFiles(opts.sessions);
  const stats = {
    files: files.length,
    frames: 0,
    failedFrames: 0,
    sessions: 0,
    badLines: 0,
    userInserted: 0,
    assistantInserted: 0,
    skippedExisting: 0,
    filesFailed: 0,
  };
  const startedAt = Date.now();

  for (const file of files) {
    let decoded;
    try { decoded = decodeMultiFrameZstd(file); } catch (error) {
      stats.filesFailed += 1;
      if (!opts.quiet) console.warn(`读取失败 ${file}: ${error?.message ?? error}`);
      continue;
    }
    stats.frames += decoded.frames;
    stats.failedFrames += decoded.failedFrames;
    if (!decoded.text) continue;

    let header = null;
    const lines = decoded.text.split(/\r?\n/).filter(Boolean);
    let fileSessionId = path.basename(path.dirname(file));
    let cwd = null;
    const lastAssistantByTurn = new Map();
    let touched = false;

    for (const line of lines) {
      let ev;
      try { ev = JSON.parse(line); } catch { stats.badLines += 1; continue; }
      if (!header && ev.type === 'session') {
        header = ev;
        fileSessionId = String(ev.id || fileSessionId);
        cwd = ev.cwd ?? null;
        stats.sessions += 1;
        continue;
      }
      if (ev.type === 'user/message') {
        const d = ev.data || {};
        if (d.role !== 'user' || d.source?.kind !== 'user') continue;
        const text = extractText(d.content).trim();
        if (!text) continue;
        const inserted = store.addObservation({
          sessionId: fileSessionId,
          seq: Number(ev.seq),
          role: 'user',
          content: text,
          cwd,
          createdAt: Number(ev.time) || Date.now(),
        });
        if (inserted) { stats.userInserted += 1; touched = true; } else stats.skippedExisting += 1;
        continue;
      }
      if (ev.type === 'assistant/message') {
        const d = ev.data || {};
        const msg = d.message || {};
        if (msg.role !== 'assistant') continue;
        const text = extractText(msg.content).trim();
        if (!text) continue;
        lastAssistantByTurn.set(d.turn, { seq: Number(ev.seq), time: Number(ev.time) || Date.now(), content: text });
        continue;
      }
      if (ev.type === 'turn/end') {
        if (!opts.assistant) { lastAssistantByTurn.delete(ev.data?.turn); continue; }
        const d = ev.data || {};
        const last = lastAssistantByTurn.get(d.turn);
        lastAssistantByTurn.delete(d.turn);
        if (!last) continue;
        const inserted = store.addObservation({
          sessionId: fileSessionId,
          seq: last.seq,
          role: 'assistant',
          content: last.content,
          cwd,
          createdAt: last.time,
        });
        if (inserted) { stats.assistantInserted += 1; touched = true; } else stats.skippedExisting += 1;
      }
    }
    if (touched && !opts.quiet) {
      console.log(`已处理 ${path.basename(path.dirname(file))} (${path.basename(file)})`);
    }
  }

  const dbStats = store.stats();
  store.close();
  console.log('=== backfill 完成 ===');
  console.log(JSON.stringify({
    ...stats,
    elapsedMs: Date.now() - startedAt,
    db: dbStats,
  }, null, 2));
}

main();
