// 设置页使用的 HTTP API（挂在 DSH webServer 上，同源 /solid-memory/api/*）。
// 只暴露：读取状态、保存设置（含把 API Key 存进 DSH 凭证服务）、测试连通性、立即压缩。
// API Key 永远不会出现在任何响应或设置文件里，只返回 configured/source/masked。

import { MODEL_PRESETS, PROVIDER_PRESETS, applySettingsToGlm, editableView, loadSettingsFile, normalizeSettings, saveSettingsFile } from './settings.js';

export const API_BASE = '/solid-memory/api';
const MAX_BODY_BYTES = 64 * 1024;

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function sendJson(res, status, value) {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

/** 校验 + 规整 API Key（去首尾空白、去掉误粘贴的 Bearer 前缀）。 */
function cleanKey(raw) {
  let key = String(raw ?? '').trim();
  if (/^bearer\s+/i.test(key)) key = key.replace(/^bearer\s+/i, '').trim();
  return key;
}

/**
 * 创建设置 API 控制器（与 HTTP 解耦，便于单测）。
 * @param {{cfg:any, store:any, glm:any, compressor:any, credentials?:any, log?:(m:string)=>void}} rt
 */
export function createSettingsApi(rt) {
  const { cfg, store, glm, compressor } = rt;

  function statePayload() {
    return {
      ok: true,
      config: editableView(cfg),
      presets: { models: MODEL_PRESETS, providers: PROVIDER_PRESETS },
      settingsFile: cfg.settingsFile,
      dbPath: cfg.dbPath,
      glmEnabled: cfg.glm.enabled !== false,
      stats: store.stats(),
      compressor: { ...compressor.status(), pending: store.listPendingCompression({ limit: 100000 }).length },
    };
  }

  /** 完整状态（异步：带 key 描述）。 */
  async function state() {
    let secrets;
    let credentialService = Boolean(rt.credentials && typeof rt.credentials.describe === 'function');
    // 读取 key 状态：忽略 glm.enabled（关了功能也能看到是否已存 key）
    try {
      const info = await glm.describeKey({ ignoreEnabled: true });
      secrets = {
        serviceAvailable: credentialService,
        credentialRef: cfg.glm.credentialRef,
        configured: info.configured === true,
        source: info.source,
        masked: info.masked,
      };
    } catch (error) {
      secrets = { serviceAvailable: credentialService, credentialRef: cfg.glm.credentialRef, configured: false, source: 'none', masked: '', error: String(error?.message ?? error) };
    }
    return { ...statePayload(), secrets };
  }

  /**
   * 保存设置。body = { config: {...}, apiKey?: string, clearKey?: boolean }
   */
  async function save(body) {
    const problems = [];
    let savedSettings = null;
    if (body && typeof body.config === 'object' && body.config !== null) {
      const { settings, problems: cfgProblems } = normalizeSettings(body.config);
      problems.push(...cfgProblems);
      if (cfgProblems.length === 0) {
        try {
          saveSettingsFile(cfg.settingsFile, settings);
          savedSettings = settings;
        } catch (error) {
          return { ok: false, error: `设置写入失败: ${error?.message ?? error}` };
        }
      } else {
        return { ok: false, error: problems.join('；'), problems };
      }
    }

    // API Key：先验证凭证服务是否可用，避免“以为存了其实没存”。
    const wantsKey = typeof body?.apiKey === 'string' && cleanKey(body.apiKey).length > 0;
    const wantsClear = body?.clearKey === true;
    let keyTouched = false;
    if (wantsKey || wantsClear) {
      const creds = rt.credentials;
      if (!creds || typeof creds.set !== 'function') {
        problems.push('当前 profile 没有可用的 credentials 服务，API Key 未保存。可改用环境变量 SOLID_MEMORY_API_KEY 或 ZHIPU_API_KEY。');
      } else {
        const ref = cfg.glm.credentialRef;
        try {
          if (wantsClear) {
            await creds.unset(ref);
            keyTouched = true;
          } else {
            const key = cleanKey(body.apiKey);
            if (key.length > 512 || /\s/.test(key)) throw new Error('API Key 格式看起来不对（含空白或过长）');
            await creds.set(ref, key);
            keyTouched = true;
          }
        } catch (error) {
          problems.push(`保存 API Key 失败: ${error?.message ?? error}`);
        }
      }
    }

    if (savedSettings) {
      applySettingsToGlm(cfg.glm, cfg.compression, savedSettings);
      if (compressor) compressor.paused = !(cfg.compression.enabled === true);
      rt.screenCooldownUntil = 0;
      if (compressor) compressor.cooldownUntil = 0;
    }
    if ((keyTouched || savedSettings) && compressor && cfg.compression.enabled !== false && cfg.glm.enabled !== false) {
      try { compressor.start(); } catch { /* ignore */ }
    }
    const payload = await state();
    return { ...payload, saved: savedSettings !== null || keyTouched, ...(problems.length ? { problems } : {}) };
  }

  /** 测试当前模型/地址/Key 的连通性。 */
  async function test() {
    if (cfg.glm.enabled === false) return { ok: false, error: '语义功能（glm.enabled）在配置里已关闭。' };
    const info = await glm.describeKey({ ignoreEnabled: true });
    if (!info.configured) return { ok: false, error: '还没有配置 API Key。请在上方填入并保存。' };
    const result = await glm.testConnection();
    return { ...result, baseURL: cfg.glm.baseURL };
  }

  /** 立即触发一次后台压缩（不等它跑完；进度在 state.compressor 里看）。 */
  async function compress() {
    if (cfg.glm.enabled === false) return { ok: false, error: '语义功能（glm.enabled）在配置里已关闭。' };
    if (cfg.compression.enabled === false) return { ok: false, error: '语义压缩已在设置中关闭。' };
    const info = await glm.describeKey({ ignoreEnabled: true });
    if (!info.configured) return { ok: false, error: '还没有配置 API Key。' };
    const pending = store.listPendingCompression({ limit: 100000 }).length;
    try {
      if (compressor.paused) compressor.paused = false;
      compressor.now();
      // 保险：若刚处于 running，now() 是 no-op；等本轮结束时 compressor 自己还会继续。
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
    return { ok: true, pending, ...statePayload() };
  }

  /**
   * HTTP handler。
   */
  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const method = String(req.method || 'GET').toUpperCase();
    let sub = url.pathname.startsWith(API_BASE) ? url.pathname.slice(API_BASE.length) : url.pathname;
    sub = sub.replace(/\/+$/, '') || '/';
    try {
      if (method === 'GET' && sub === '/state') return sendJson(res, 200, await state());
      if (method === 'POST' && sub === '/save') {
        const body = await readJsonBody(req);
        if (body === null) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        const result = await save(body);
        return sendJson(res, result.ok === false ? 400 : 200, result);
      }
      if (method === 'POST' && sub === '/test') return sendJson(res, 200, await test());
      if (method === 'POST' && sub === '/compress') return sendJson(res, 200, await compress());
      return sendJson(res, 404, { ok: false, error: 'not-found' });
    } catch (error) {
      rt.log?.(`settings api failed: ${error?.message ?? error}`);
      return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  }

  return { state, save, test, compress, handle };
}

/**
 * 在 DSH webServer 上注册设置 API 路由。返回 disposer（或 null：没有 webServer 时）。
 */
export function registerSettingsRoutes(ctx, rt) {
  const api = createSettingsApi(rt);
  rt.settingsApi = api;
  let webServer = null;
  try {
    webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : (ctx.webServer ?? null);
  } catch {
    webServer = null;
  }
  if (!webServer || typeof webServer.register !== 'function') {
    rt.log?.('webServer 不可用，设置页 API 未注册（设置只能通过配置文件修改）');
    return { api, dispose: () => {}, registered: false };
  }
  let dispose = () => {};
  ctx.effect(() => {
    dispose = webServer.register({ kind: 'prefix', path: API_BASE, handler: (req, res) => api.handle(req, res) });
    return () => { try { dispose?.(); } catch { /* ignore */ } };
  }, 'solid-memory settings api');
  return { api, dispose: () => { try { dispose?.(); } catch { /* ignore */ } }, registered: true };
}

export { loadSettingsFile };
