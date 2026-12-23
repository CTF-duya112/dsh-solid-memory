import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { makeHarness, tmpDb, userMsg } from './helpers.mjs';
import { loadSettingsFile, normalizeSettings, saveSettingsFile } from '../lib/settings.js';
import { createSettingsApi } from '../lib/api.js';

function memoryCredentials() {
  const map = new Map();
  return {
    map,
    async resolve(ref) { const v = map.get(ref); return v ? { value: v, source: 'store' } : undefined; },
    async set(ref, value) { map.set(ref, value); },
    async unset(ref) { map.delete(ref); },
    async describe(ref) { const v = map.get(ref); return { configured: Boolean(v), writable: true, masked: v ? '••••' : undefined }; },
  };
}

function startMock() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      requests.push({ url: req.url, auth: req.headers.authorization, body });
      if (body.model === 'boom-model') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/v4`,
      requests,
      close: () => new Promise((r) => server.close(() => r())),
    }));
  });
}

function fakeReq(method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function fakeRes() {
  const res = {
    status: 0, headers: null, body: '', headersSent: false, writableEnded: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
    end(chunk) { this.body += chunk ?? ''; this.writableEnded = true; },
  };
  return res;
}

async function callApi(api, method, sub, body) {
  const res = fakeRes();
  await api.handle(fakeReq(method, `/solid-memory/api${sub}`, body), res);
  return { status: res.status, json: JSON.parse(res.body) };
}

test('normalizeSettings validates and clamps', () => {
  const bad = normalizeSettings({ baseURL: 'ftp://x', model: '', digestChars: 1 });
  assert.ok(bad.problems.length >= 2);
  assert.equal(bad.settings.baseURL, undefined);
  const good = normalizeSettings({ baseURL: 'https://open.bigmodel.cn/api/paas/v4/', model: ' glm-4.7-flash ', digestChars: 5000, screenCandidates: 99, screenMinScore: 2, compressionEnabled: false, screeningEnabled: true });
  assert.equal(good.problems.length, 0);
  assert.equal(good.settings.baseURL, 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(good.settings.model, 'glm-4.7-flash');
  assert.equal(good.settings.digestChars, 1000);
  assert.equal(good.settings.screenCandidates, 40);
  assert.equal(good.settings.screenMinScore, 1);
  assert.equal(good.settings.compressionEnabled, false);
  assert.equal(good.settings.screeningEnabled, true);
  // roundtrip file
  const dir = path.dirname(tmpDb('settingsfile'));
  const file = path.join(dir, `settings-${Date.now()}.json`);
  saveSettingsFile(file, good.settings);
  const back = loadSettingsFile(file);
  assert.equal(back.model, 'glm-4.7-flash');
  fs.rmSync(file, { force: true });
});

test('settings API: save model/baseURL/key, key goes to credentials only, state masks it', async () => {
  const db = tmpDb('api');
  const creds = memoryCredentials();
  const h = makeHarness(db, { credentials: creds });
  const rt = { cfg: h.config, store: h.store, glm: h.glm, compressor: h.compressor, credentials: creds, log: () => {} };
  // makeHarness returns original plain config object; resolveConfig produced a derived cfg inside apply — expose via helper below
  const api = h.api; // captured in makeHarness (see helpers)
  assert.ok(api, 'api captured');

  const initial = await callApi(api, 'GET', '/state');
  assert.equal(initial.status, 200);
  assert.equal(initial.json.ok, true);
  assert.equal(initial.json.secrets.configured, false);
  assert.equal(initial.json.config.model, 'glm-4-flash');
  assert.ok(Array.isArray(initial.json.presets.models) && initial.json.presets.models.length > 0);

  const saved = await callApi(api, 'POST', '/save', {
    config: { baseURL: 'https://example.invalid/v4', model: 'my-custom-model', digestChars: 240, screenCandidates: 12, screenMinScore: 0.5, compressionEnabled: true, screeningEnabled: false },
    apiKey: 'sk-test-secret-0123456789',
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.ok, true);
  assert.equal(saved.json.config.model, 'my-custom-model');
  assert.equal(saved.json.config.baseURL, 'https://example.invalid/v4');
  assert.equal(saved.json.config.screeningEnabled, false);
  assert.equal(saved.json.secrets.configured, true);
  assert.equal(saved.json.secrets.masked, 'sk-t…6789');
  assert.equal(creds.map.get('SOLID_MEMORY_API_KEY'), 'sk-test-secret-0123456789');
  assert.ok(!JSON.stringify(saved.json).includes('sk-test-secret-0123456789'), 'response must not leak key');
  // persisted settings file: no key, has model
  const onDisk = fs.readFileSync(h.config.settingsFile, 'utf8');
  assert.ok(!onDisk.includes('sk-test-secret-0123456789'), 'settings file must not contain key');
  assert.equal(JSON.parse(onDisk).model, 'my-custom-model');
  // runtime cfg updated
  assert.equal(h.runtimeCfg.glm.model, 'my-custom-model');
  assert.equal(h.runtimeCfg.glm.screenEnabled, false);
  assert.equal(h.runtimeCfg.compression.digestChars, 240);

  // clear key
  const cleared = await callApi(api, 'POST', '/save', { clearKey: true });
  assert.equal(cleared.json.secrets.configured, false);
  assert.equal(creds.map.has('SOLID_MEMORY_API_KEY'), false);
});

test('settings API: test connection uses saved model/key and reports errors', async () => {
  const mock = await startMock();
  try {
    const db = tmpDb('apitest');
    const creds = memoryCredentials();
    creds.map.set('SOLID_MEMORY_API_KEY', 'sk-live-key');
    const h = makeHarness(db, { credentials: creds, glm: { enabled: true, baseURL: mock.url, model: 'glm-4-flash', timeoutMs: 5000 } });
    const ok = await callApi(h.api, 'POST', '/test', {});
    assert.equal(ok.json.ok, true, JSON.stringify(ok.json));
    assert.equal(ok.json.model, 'glm-4-flash');
    assert.ok(mock.requests.length >= 1);
    assert.equal(mock.requests[0].auth, 'Bearer sk-live-key');
    assert.equal(mock.requests[0].url, '/v4/chat/completions');

    // switch to a failing model via settings API and test again -> ok:false with error message
    const saved = await callApi(h.api, 'POST', '/save', { config: { baseURL: mock.url, model: 'boom-model', digestChars: 180, screenCandidates: 16, screenMinScore: 0.35, compressionEnabled: true, screeningEnabled: true } });
    assert.equal(saved.json.config.model, 'boom-model');
    const bad = await callApi(h.api, 'POST', '/test', {});
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /429/);
  } finally { await mock.close(); }
});

test('settings survive a restart: apply() loads overrides from settings file', async () => {
  const db = tmpDb('persist');
  const h = makeHarness(db, {});
  fs.writeFileSync(h.config.settingsFile, JSON.stringify({ version: 1, model: 'saved-model-x', baseURL: 'https://my.endpoint/v4', digestChars: 222 }), 'utf8');
  const h2 = makeHarness(db, {});
  assert.equal(h2.runtimeCfg.glm.model, 'saved-model-x');
  assert.equal(h2.runtimeCfg.glm.baseURL, 'https://my.endpoint/v4');
  assert.equal(h2.runtimeCfg.compression.digestChars, 222);
});

test('webServer route registration and key never returned in state payloads', async () => {
  const db = tmpDb('routes');
  const creds = memoryCredentials();
  creds.map.set('SOLID_MEMORY_API_KEY', 'sk-route-secret-987654');
  const routes = [];
  const webServer = { register(route) { routes.push(route); return () => { routes.length = 0; }; } };
  const h = makeHarness(db, { credentials: creds, webServer });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'prefix');
  assert.equal(routes[0].path, '/solid-memory/api');
  // hit the registered handler directly
  const res = fakeRes();
  await routes[0].handler(fakeReq('GET', '/solid-memory/api/state'), res);
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes('sk-route-secret-987654'));
  const json = JSON.parse(res.body);
  assert.equal(json.secrets.configured, true);
  assert.equal(json.secrets.source, 'credential:SOLID_MEMORY_API_KEY');
});
