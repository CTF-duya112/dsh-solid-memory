import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GlmClient, resolveGlmConfig } from '../lib/glm.js';
import { GlmCompressor } from '../lib/compressor.js';
import { SolidMemoryStore } from '../lib/store.js';
import { makeHarness, tmpDb, userMsg } from './helpers.mjs';

/** 本地 mock：模拟智谱 OpenAI 兼容 chat/completions。 */
function startMock() {
  const state = { requests: [], mode: 'ok', pickLast: true, pickId: '' };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      state.requests.push({ url: req.url, auth: req.headers.authorization, body });
      if (state.mode === 'fail') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock upstream failure' } }));
        return;
      }
      if (state.mode === 'broken') {
        // 模拟真实 glm-4-flash 的损坏 JSON：多个键被写到 digests 对象之外。
        const bodyText = body.messages?.[1]?.content ?? '';
        const ids = [...String(bodyText).matchAll(/id=([MH]\d+)/g)].map((m) => m[1]);
        const content = '```json\n{"digests":{' + ids.map((id) => `"${id}":"损坏格式摘要 ${id}"`).join('},"') + '}}\n```';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
        return;
      }
      const messages = body.messages || [];
      const sys = String(messages[0]?.content ?? '');
      const user = String(messages[1]?.content ?? '');
      let content = '{}';
      if (sys.includes('压缩器')) {
        const ids = [...user.matchAll(/id=([MH]\d+)/g)].map((m) => m[1]);
        const digests = {};
        for (const id of ids) digests[id] = `GLM摘要 ${id}：保留关键参数 THRESHOLD=42 与结论`;
        content = '```json\n' + JSON.stringify({ digests }) + '\n```';
      } else if (sys.includes('检索过滤器')) {
        const ids = [...user.matchAll(/\[\d+\] id=([MH]\d+)/g)].map((m) => m[1]);
        const chosen = state.pickId || (state.pickLast ? ids[ids.length - 1] : ids[0]);
        const results = ids.map((id) => ({ id, score: id === chosen ? 0.91 : 0.1, reason: id === chosen ? '直接相关' : '仅词面相似' }));
        content = JSON.stringify({ results });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}/v4`,
        state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('GLM client: summarizeBatch parses fenced JSON and screen ranks/filters', async () => {
  const mock = await startMock();
  try {
    const cfg = resolveGlmConfig({ enabled: true, baseURL: mock.url, model: 'glm-4.7-flash', apiKey: 'test-key', apiKeyEnv: 'UNSET_ENV_XYZ', timeoutMs: 5000, batchSize: 3 });
    const glm = new GlmClient(cfg);
    assert.equal(await glm.isConfigured(), true);

    const digests = await glm.summarizeBatch([
      { id: 'H1', kind: 'history', text: '一段很长的历史原文'.repeat(50) },
      { id: 'H2', kind: 'history', text: '另一段历史' },
    ], { maxChars: 120 });
    assert.equal(digests.size, 2);
    assert.match(digests.get('H1'), /^GLM摘要 H1/);
    assert.match(digests.get('H2'), /^GLM摘要 H2/);
    assert.equal(mock.state.requests.length, 1);
    assert.equal(mock.state.requests[0].auth, 'Bearer test-key');
    assert.equal(mock.state.requests[0].body.model, 'glm-4.7-flash');
    assert.equal(mock.state.requests[0].body.stream, false);

    const screened = await glm.screen('用户问的问题', [
      { id: 'M1', kind: 'memory', date: '2026-12-23', text: '候选一' },
      { id: 'M2', kind: 'memory', date: '2026-12-23', text: '候选二' },
      { id: 'H5', kind: 'history', role: 'assistant', date: '2026-12-23', text: '候选三' },
    ]);
    assert.equal(screened.length, 1, 'only score >= screenMinScore kept');
    assert.equal(screened[0].id, 'H5');
    assert.equal(screened[0].score, 0.91);
  } finally { await mock.close(); }
});

test('GLM compressor writes semantic digests back to DB', async () => {
  const mock = await startMock();
  const db = tmpDb('glm');
  const store = new SolidMemoryStore(db);
  try {
    store.saveMemory({ content: '蓝鲸项目阈值 42 毫秒，写成很长的一段话'.repeat(10), tags: '项目' });
    store.addObservation({ sessionId: 's1', seq: 1, role: 'user', content: '历史问题：蓝鲸阈值是多少？'.repeat(10) });
    store.addObservation({ sessionId: 's1', seq: 2, role: 'assistant', content: '历史回答：阈值 42 毫秒。'.repeat(10) });
    assert.equal(store.stats().memoriesByDigestSource.local, 1);
    const glm = new GlmClient(resolveGlmConfig({ enabled: true, baseURL: mock.url, model: 'glm-4-flash', apiKey: 'test-key', apiKeyEnv: 'UNSET_ENV_XYZ', timeoutMs: 5000, batchSize: 6 }));
    const comp = new GlmCompressor(store, glm, { digestChars: 120, debounceMs: 5, retryDelayMs: 5000 });
    await comp._run();
    const stats = store.stats();
    assert.equal(stats.memoriesByDigestSource.glm, 1);
    assert.equal(stats.observationsByDigestSource.glm, 2);
    assert.equal(stats.observationsByDigestSource.local, undefined);
    assert.equal(comp.list ? true : true, true);
    assert.equal(comp.stats.processed, 3);
    const row = store.db.prepare('SELECT digest, digest_source, digest_model FROM memories WHERE id = 1').get();
    assert.match(row.digest, /GLM摘要 M1/);
    assert.equal(row.digest_source, 'glm');
    assert.equal(row.digest_model, 'glm-4-flash');
    const obs = store.db.prepare('SELECT digest, digest_source FROM observations WHERE id = 1').get();
    assert.match(obs.digest, /GLM摘要 H1/);
    assert.equal(obs.digest_source, 'glm');
    // 全部压完后 pending 为空
    assert.equal(store.listPendingCompression({ limit: 10 }).length, 0);
    // 原文仍然完整保留
    const full = store.readOriginal('M1');
    assert.ok(full.ok && full.content.includes('蓝鲸项目阈值 42 毫秒'));
  } finally { store.close(); await mock.close(); }
});

test('smart recall: GLM screens local candidates and injects only the truly relevant one', async () => {
  const mock = await startMock();
  try {
    mock.state.pickId = 'M2'; // GLM 认为第二条固化记忆才真正相关
    const db = tmpDb('smart');
    const h = makeHarness(db, { glm: { enabled: true, baseURL: mock.url, apiKey: 'test-key', apiKeyEnv: 'UNSET_ENV_XYZ', timeoutMs: 5000, screenEnabled: true, screenMinScore: 0.35, screenCandidates: 10 } });
    const save = h.tools.get('solid_memory_save');
    await save.execute({ content: '测试关键字 蓝鲸阈值 的无关说明：这是第一条候选，只提到测试关键字。', tags: '测试' }, {});
    await save.execute({ content: '测试关键字 蓝鲸阈值 的第二条候选：真正相关的是阈值 42 毫秒，作者老王。', tags: '测试' }, {});
    const preStep = h.listeners.get('agent/pre-step')[0];
    const msg = userMsg('u-smart', '测试关键字 蓝鲸阈值 到底是多少？');
    const decision = await preStep({ agent: { id: 'smart-s', session: { id: 'smart-s' } }, messages: [msg], turn: 1, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [msg] }));
    const injected = decision.messages.filter((m) => m.source?.kind === 'solid-memory');
    assert.equal(injected.length, 1, 'one memory context injected');
    assert.equal(injected[0].source.items, 1, 'only GLM-selected candidate kept');
    assert.match(injected[0].content[0].text, /第二条候选/);
    assert.doesNotMatch(injected[0].content[0].text, /第一条候选/);
    // 确认确实调用了检索过滤器
    assert.ok(mock.state.requests.some((r) => String(r.body.messages?.[0]?.content ?? '').includes('检索过滤器')));
  } finally { await mock.close(); }
});

test('smart recall falls back to local ranking when GLM fails', async () => {
  const mock = await startMock();
  try {
    mock.state.mode = 'fail';
    const db = tmpDb('fallback');
    const h = makeHarness(db, { glm: { enabled: true, baseURL: mock.url, apiKey: 'test-key', apiKeyEnv: 'UNSET_ENV_XYZ', timeoutMs: 5000, screenEnabled: true, screenMinScore: 0.35, screenCandidates: 10 } });
    await h.tools.get('solid_memory_save').execute({ content: '回退测试 火星基地 后勤条例', tags: '回退' }, {});
    const preStep = h.listeners.get('agent/pre-step')[0];
    const msg = userMsg('u-fb', '回退测试 火星基地');
    const decision = await preStep({ agent: { id: 'fb-s', session: { id: 'fb-s' } }, messages: [msg], turn: 1, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [msg] }));
    const injected = decision.messages.filter((m) => m.source?.kind === 'solid-memory');
    assert.equal(injected.length, 1, 'fallback local recall still injects');
    assert.match(injected[0].content[0].text, /火星基地/);
  } finally { await mock.close(); }
});

test('GLM key can come from a local key file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'glmkey-'));
  const keyFile = path.join(dir, 'glm-api-key.txt');
  fs.writeFileSync(keyFile, 'sk-local-test-key\n', 'utf8');
  try {
    const glm = new GlmClient(resolveGlmConfig({ enabled: true, apiKeyEnv: 'UNSET_ENV_XYZ' }), { keyFilePath: keyFile });
    assert.equal(await glm.resolveApiKey(), 'sk-local-test-key');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('plugin starts background GLM compression automatically and picks up new memories', async () => {
  const mock = await startMock();
  try {
    const db = tmpDb('auto');
    const h = makeHarness(db, { glm: { enabled: true, baseURL: mock.url, apiKey: 'test-key', apiKeyEnv: 'UNSET_ENV_XYZ', timeoutMs: 5000, compressExisting: true, batchSize: 3 } });
    await h.tools.get('solid_memory_save').execute({ content: '自动压缩测试：阈值 42 毫秒。'.repeat(12), tags: '自动' }, {});
    let stats = null;
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 200));
      const s = new SolidMemoryStore(db);
      stats = s.stats();
      s.close();
      if ((stats.memoriesByDigestSource.glm ?? 0) >= 1) break;
    }
    assert.ok((stats?.memoriesByDigestSource.glm ?? 0) >= 1, 'background compressor should turn the new memory into a GLM digest');
  } finally { await mock.close(); }
});

test('summarizeItems tolerates malformed GLM JSON and recovers every digest', async () => {
  const mock = await startMock();
  try {
    mock.state.mode = 'broken';
    const glm = new GlmClient(resolveGlmConfig({ enabled: true, baseURL: mock.url, apiKey: 'test-key', apiKeyEnv: 'UNSET_ENV_XYZ', timeoutMs: 5000 }));
    const items = ['H804', 'H803', 'H802'].map((id, i) => ({ id, kind: 'history', text: '原文' + i }));
    const out = await glm.summarizeItems(items, { maxChars: 120 });
    assert.equal(out.digests.size, 3);
    assert.match(out.digests.get('H804'), /损坏格式摘要 H804/);
    assert.match(out.digests.get('H803'), /损坏格式摘要 H803/);
    assert.equal(mock.state.requests.length, 1, 'single tolerant batch call, no retries needed');
  } finally { await mock.close(); }
});
