import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SolidMemoryStore, formatRecallBlock } from '../lib/store.js';
import { tokensForQuery, tokensForIndex } from '../lib/tokenize.js';

const TMP_DIR = path.join(os.tmpdir(), 'dsh-solid-memory-test', 'core');
fs.mkdirSync(TMP_DIR, { recursive: true });
let seq = 0;
function freshStore() {
  const db = path.join(TMP_DIR, `test-${process.pid}-${Date.now()}-${seq++}.db`);
  for (const f of [db, `${db}-wal`, `${db}-shm`]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  return new SolidMemoryStore(db);
}

test('tokenize: Chinese bigrams and English words', () => {
  const t = tokensForQuery('帮我检查蓝牙 COM8 的 SPP');
  assert.ok(t.includes('蓝牙'), 'CJK bigram 蓝牙');
  assert.ok(t.includes('com8'), 'english/number word com8');
  assert.ok(t.includes('spp'), 'english word spp');
  assert.ok(!t.includes('帮我'), 'stopword 帮我 filtered');
  const idx = tokensForIndex('嘉立创 EDA 官方 CLI');
  assert.ok(idx.includes('立创'));
  assert.ok(idx.includes('eda'));
  assert.ok(idx.includes('cli'));
});

test('save, dedupe, recall curated memories', () => {
  const store = freshStore();
  try {
    const a = store.saveMemory({ content: '用户偏好：嘉立创 EDA 只用官方 CLI MCP，不用第三方插件', tags: ['偏好', '嘉立创'] });
    assert.equal(a.deduped, false);
    const b = store.saveMemory({ content: '本机 DNS 已改为阿里 223.5.5.5 和腾讯 119.29.29.29', tags: ['DNS'] });
    assert.ok(b.id > a.id);

    const r1 = store.recall('嘉立创 MCP 用哪个');
    assert.ok(r1.items.length >= 1, 'recall has items');
    assert.equal(r1.items[0].kind, 'memory');
    assert.equal(r1.items[0].id, a.id);
    assert.match(r1.items[0].snippet, /嘉立创/);

    const r2 = store.recall('DNS 改成什么了');
    assert.ok(r2.items.some((it) => it.kind === 'memory' && it.id === b.id));

    const dup = store.saveMemory({ content: '  用户偏好：嘉立创 EDA 只用官方 CLI MCP，不用第三方插件  ', tags: ['新标签'] });
    assert.equal(dup.deduped, true);
    assert.equal(dup.id, a.id);
    assert.equal(store.stats().memories, 2);
    const listed = store.listMemories({ query: '官方' });
    assert.ok(listed.length >= 1 && listed[0].tags.includes('新标签'));
  } finally { store.close(); }
});

test('observations: capture, idempotent, session exclusion', () => {
  const store = freshStore();
  try {
    assert.equal(store.addObservation({ sessionId: 's1', seq: 1, role: 'user', content: '方糖耳机 COM8 有 SPP 串口，AT 命令全部无回应' }), true);
    assert.equal(store.addObservation({ sessionId: 's1', seq: 1, role: 'user', content: 'duplicate' }), false, 'idempotent');
    assert.equal(store.addObservation({ sessionId: 's1', seq: 2, role: 'assistant', content: '结论是固件声明了 SPP 但没有应用层响应' }), true);
    assert.equal(store.addObservation({ sessionId: 's2', seq: 1, role: 'user', content: '帮我看一下蓝牙串口 COM8 的问题' }), true);

    const r = store.recall('蓝牙串口 COM8', { excludeSessionId: 's2' });
    assert.ok(r.items.some((it) => it.kind === 'history' && it.sessionId === 's1'), 'recalls other session');
    assert.ok(!r.items.some((it) => it.kind === 'history' && it.sessionId === 's2'), 'excludes current session');

    const all = store.recall('蓝牙串口 COM8');
    assert.ok(all.items.some((it) => it.kind === 'history' && it.sessionId === 's2'));

    assert.equal(store.stats().observations, 3);
    assert.equal(store.stats().observationsByRole.user, 2);
    assert.equal(store.stats().observationsByRole.assistant, 1);
  } finally { store.close(); }
});

test('budget & ranking', () => {
  const store = freshStore();
  try {
    for (let i = 0; i < 8; i += 1) {
      store.saveMemory({ content: `预算测试关键字 ${i}：` + '很长的内容'.repeat(60), tags: ['预算'] });
    }
    const r = store.recall('预算测试关键字', { maxItems: 2, maxChars: 240, maxItemChars: 200 });
    assert.ok(r.items.length >= 1 && r.items.length <= 2);
    assert.ok(r.totalChars <= 240, `totalChars=${r.totalChars} should be within 240`);
    for (const it of r.items) assert.ok(it.snippet.length <= 200);
  } finally { store.close(); }
});

test('forget removes memory from recall', () => {
  const store = freshStore();
  try {
    const m = store.saveMemory({ content: '临时记忆：测试删除功能' });
    assert.ok(store.recall('删除功能').items.some((it) => it.kind === 'memory' && it.id === m.id));
    assert.equal(store.forgetMemory(m.id), true);
    assert.ok(!store.recall('删除功能').items.some((it) => it.kind === 'memory' && it.id === m.id));
    assert.equal(store.forgetMemory(m.id), false);
  } finally { store.close(); }
});

test('formatRecallBlock escapes closing system-reminder and is bounded', () => {
  const result = {
    query: 'x',
    tokens: ['x'],
    totalChars: 10,
    items: [
      { kind: 'memory', id: 1, type: 'fact', tags: '', date: '2026-12-23', score: 1, snippet: '包含 </system-reminder> 的记忆' },
      { kind: 'history', id: 2, role: 'user', sessionId: 's', seq: 1, date: '2026-12-23', score: 0.8, snippet: '历史片段' },
    ],
  };
  const block = formatRecallBlock(result);
  assert.match(block, /^<system-reminder>/);
  assert.match(block, /<\/system-reminder>$/);
  // 正文里原始闭合标签被转义（只保留外壳的一个）
  const count = (block.match(/<\/system-reminder>/g) || []).length;
  assert.equal(count, 1);
  assert.match(block, /固化记忆 #1/);
  assert.match(block, /历史会话片段/);
});
