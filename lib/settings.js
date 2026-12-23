// 设置持久化 + 校验：非敏感选项写入与数据库同目录的 solid-memory.settings.json；
// API Key 只写入 DSH 凭证服务（ctx.credentials）或由环境变量提供，绝不写入此文件。

import fs from 'node:fs';
import path from 'node:path';

export const SETTINGS_VERSION = 1;

/** 常用模型预设（可手输任意模型 id）。 */
export const MODEL_PRESETS = [
  { value: 'glm-4-flash', label: 'GLM-4-Flash · 智谱免费档，稳定', vendor: 'zhipu' },
  { value: 'glm-4.7-flash', label: 'GLM-4.7-Flash · 智谱免费档，高峰易 429', vendor: 'zhipu' },
  { value: 'glm-4.5-flash', label: 'GLM-4.5-Flash', vendor: 'zhipu' },
  { value: 'glm-4-plus', label: 'GLM-4-Plus', vendor: 'zhipu' },
  { value: 'glm-4-air', label: 'GLM-4-Air', vendor: 'zhipu' },
  { value: 'glm-4-long', label: 'GLM-4-Long', vendor: 'zhipu' },
  { value: 'glm-4-flashx', label: 'GLM-4-FlashX', vendor: 'zhipu' },
];

/** 接口地址预设（可手输任意 OpenAI 兼容 base URL）。 */
export const PROVIDER_PRESETS = [
  { id: 'zhipu-cn', label: '智谱开放平台 · open.bigmodel.cn（国内）', baseURL: 'https://open.bigmodel.cn/api/paas/v4' },
  { id: 'zai-intl', label: 'Z.ai 国际站 · api.z.ai', baseURL: 'https://api.z.ai/api/paas/v4' },
  { id: 'custom', label: '自定义 OpenAI 兼容接口…', baseURL: '' },
];

/** 运行时可调（且可持久化）的设置字段。 */
export const EDITABLE_KEYS = ['baseURL', 'model', 'compressionEnabled', 'screeningEnabled', 'digestChars', 'screenCandidates', 'screenMinScore', 'credentialRef'];

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/** 尽量把用户输入规整成可持久化的设置对象；返回 { settings, problems }。 */
export function normalizeSettings(raw) {
  const problems = [];
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { version: SETTINGS_VERSION };

  if (src.baseURL !== undefined) {
    let url = String(src.baseURL ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 500) {
      problems.push('baseURL 必须是 http(s) 地址，且不超过 500 字符');
    } else {
      out.baseURL = url;
    }
  }
  if (src.model !== undefined) {
    const model = String(src.model ?? '').trim();
    if (!model || model.length > 120 || /[\r\n\t]/.test(model)) {
      problems.push('model 不能为空，且不超过 120 字符');
    } else {
      out.model = model;
    }
  }
  if (src.compressionEnabled !== undefined) out.compressionEnabled = src.compressionEnabled !== false;
  if (src.screeningEnabled !== undefined) out.screeningEnabled = src.screeningEnabled !== false;
  if (src.digestChars !== undefined) out.digestChars = Math.round(clampNumber(src.digestChars, 40, 1000, 180));
  if (src.screenCandidates !== undefined) out.screenCandidates = Math.round(clampNumber(src.screenCandidates, 2, 40, 16));
  if (src.screenMinScore !== undefined) out.screenMinScore = clampNumber(src.screenMinScore, 0, 1, 0.35);
  if (src.credentialRef !== undefined) {
    const ref = String(src.credentialRef ?? '').trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref) && ref.length <= 80) out.credentialRef = ref;
    else problems.push('credentialRef 必须是大写/下划线标识（如 SOLID_MEMORY_API_KEY）');
  }
  return { settings: out, problems };
}

/** 读取设置文件；不存在/损坏时返回 {}。 */
export function loadSettingsFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return {};
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const { settings } = normalizeSettings(parsed);
    return settings;
  } catch {
    return {};
  }
}

/** 原子写入设置文件。 */
export function saveSettingsFile(file, settings) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 把设置文件中的持久化覆盖项应用到运行时配置对象上（就地修改）。 */
export function applySettingsToGlm(glmCfg, compressionCfg, settings) {
  if (!settings || typeof settings !== 'object') return;
  if (typeof settings.baseURL === 'string') glmCfg.baseURL = settings.baseURL;
  if (typeof settings.model === 'string') glmCfg.model = settings.model;
  if (typeof settings.credentialRef === 'string') glmCfg.credentialRef = settings.credentialRef;
  if (typeof settings.screeningEnabled === 'boolean') glmCfg.screenEnabled = settings.screeningEnabled;
  if (Number.isFinite(Number(settings.screenCandidates))) glmCfg.screenCandidates = Number(settings.screenCandidates);
  if (Number.isFinite(Number(settings.screenMinScore))) glmCfg.screenMinScore = Number(settings.screenMinScore);
  if (compressionCfg) {
    if (typeof settings.compressionEnabled === 'boolean') compressionCfg.enabled = settings.compressionEnabled;
    if (Number.isFinite(Number(settings.digestChars))) compressionCfg.digestChars = Number(settings.digestChars);
  }
}

/** 当前生效设置的可编辑视图（用于设置页）。 */
export function editableView(cfg) {
  return {
    baseURL: cfg.glm.baseURL,
    model: cfg.glm.model,
    compressionEnabled: cfg.compression.enabled === true,
    screeningEnabled: cfg.glm.screenEnabled === true,
    digestChars: cfg.compression.digestChars,
    screenCandidates: cfg.glm.screenCandidates,
    screenMinScore: cfg.glm.screenMinScore,
    credentialRef: cfg.glm.credentialRef,
  };
}
