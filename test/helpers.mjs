// 测试夹具：模拟 DSH 宿主上下文（commands / tools / 事件 / config）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, __testHooks } from '../index.js';

const TMP_DIR = path.join(os.tmpdir(), 'dsh-solid-memory-test', 'integration');
fs.mkdirSync(TMP_DIR, { recursive: true });

let counter = 0;

export function tmpDb(prefix = 'integration') {
  const db = path.join(TMP_DIR, `${prefix}-${process.pid}-${Date.now()}-${counter++}.db`);
  for (const f of [db, `${db}-wal`, `${db}-shm`]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
  return db;
}

export function userMsg(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r-' + id } };
}

export function makeHarness(dbPath, overrides = {}) {
  const listeners = new Map();
  const commands = new Map();
  const tools = new Map();
  const config = {
    dbPath,
    settingsFile: `${dbPath}.settings.json`,
    recall: { enabled: true, maxItems: 5, maxChars: 800, maxItemChars: 220, minScore: 0.25, includeCurrentSession: false, ...(overrides.recall || {}) },
    capture: { enabled: true, assistant: true, ...(overrides.capture || {}) },
    compression: { enabled: true, digestChars: 120, fullMaxChars: 2000, fullMaxTotal: 3000, autoExpandItems: 2, ...(overrides.compression || {}) },
    glm: { enabled: false, ...(overrides.glm || {}) },
  };
  const ctx = {
    get(name) {
      if (name === 'config') return { '@local/dsh-solid-memory': config, 'dsh-solid-memory': config };
      if (name === 'credentials') return overrides.credentials ?? null;
      if (name === 'webServer') return overrides.webServer ?? null;
      return null;
    },
    on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); return () => {}; },
    effect(fn) { return fn(); },
    commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name); } },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    logger: { warn() {}, info() {} },
  };
  apply(ctx, config);
  const rt = __testHooks.lastRt;
  return { listeners, commands, tools, config, ctx, api: rt?.settingsApi, glm: rt?.glm, compressor: rt?.compressor, runtimeCfg: rt?.cfg, store: rt?.store };
}
