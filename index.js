// DSH 固化记忆插件（方案 B）
// 纯 Node（内置 node:sqlite + FTS5），不依赖外部 Python 服务。
//
// 能力：
//   1) 固化记忆：/remember 命令 + solid_memory_save 工具，写入 memories 表
//   2) 自动养鱼：监听 session/event，把每条真实用户消息 + 每轮最终助手回复写入 observations
//   3) 自动召回（压缩层）：监听 agent/pre-step，先用用户消息检索记忆，把 top-N 压缩摘要
//      （digest，不是全文）作为 system-reminder 注入本轮上下文，总长受 maxChars 限制
//   4) 按需回注原文：solid_memory_read 工具读取完整原文并自动进入上下文；
//      模型调用 solid_memory_search(detail=true) 直接取原文；用户明确问“详细/完整/原文”时
//      pre-step 也会自动展开 top 命中条目的完整原文（受 fullMaxChars/fullMaxTotal 限制）
//   5) 可检索：solid_memory_search 工具 + /memories 命令
//   6) 可管理：/forget <id> 软删除固化记忆

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { SolidMemoryStore, formatRecallBlock, formatDate, makeDigest, refOf } from './lib/store.js';
import { GlmClient, resolveGlmConfig } from './lib/glm.js';
import { GlmCompressor } from './lib/compressor.js';
import { MODEL_PRESETS, PROVIDER_PRESETS, applySettingsToGlm, editableView, loadSettingsFile, normalizeSettings, saveSettingsFile } from './lib/settings.js';
import { registerSettingsRoutes } from './lib/api.js';

export const name = 'dsh-solid-memory';
export const inject = ['commands', 'tools'];

/** 仅测试用：最近一次 apply 创建的运行时对象。 */
export const __testHooks = { lastRt: null };

const SOURCE_KIND = 'solid-memory';
const MAX_MEMORY_INPUT_CHARS = 200000;
// 用户消息里出现这些词时，认为意图是“要细节/原文”，pre-step 自动展开命中条目的完整原文。
const DETAIL_INTENT_RE = /(详细|细节|完整|原文|原话|具体|全部|展开|逐字|全文|完整内容|详细内容|具体参数|所有细节)/i;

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

function truncate(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1))}…`;
}

function parseRememberInput(rawInput) {
  const tags = [];
  const text = String(rawInput ?? '')
    .replace(/(^|\s)#([^\s#]+)/g, (_m, pre, tag) => {
      if (tag) tags.push(tag);
      return pre;
    })
    .trim();
  return { text, tags };
}

function resolveConfig(ctx, passed) {
  let raw = passed;
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) {
    let root = null;
    try {
      root = typeof ctx.get === 'function' ? ctx.get('config') : null;
    } catch {
      root = null;
    }
    raw = root?.['@local/dsh-solid-memory'] ?? root?.['dsh-solid-memory'] ?? {};
  }
  const recallIn = raw.recall && typeof raw.recall === 'object' ? raw.recall : {};
  const captureIn = raw.capture && typeof raw.capture === 'object' ? raw.capture : {};
  const compressionIn = raw.compression && typeof raw.compression === 'object' ? raw.compression : {};
  const envHome = process.env.DSH_HOME || process.env.USERPROFILE || process.cwd();
  const dbPath = typeof raw.dbPath === 'string' && raw.dbPath.trim()
    ? raw.dbPath.trim()
    : path.join(envHome, 'solid-memory', 'solid-memory.db');
  return {
    dbPath,
    settingsFile: typeof raw.settingsFile === 'string' && raw.settingsFile.trim()
      ? raw.settingsFile.trim()
      : path.join(path.dirname(dbPath), 'solid-memory.settings.json'),
    recall: {
      enabled: recallIn.enabled !== false,
      maxItems: Number.isFinite(Number(recallIn.maxItems)) ? Math.max(1, Math.min(20, Number(recallIn.maxItems))) : 5,
      maxChars: Number.isFinite(Number(recallIn.maxChars)) ? Math.max(200, Math.min(8000, Number(recallIn.maxChars))) : 800,
      maxItemChars: Number.isFinite(Number(recallIn.maxItemChars)) ? Math.max(60, Math.min(4000, Number(recallIn.maxItemChars))) : 220,
      minScore: Number.isFinite(Number(recallIn.minScore)) ? Number(recallIn.minScore) : 0.55,
      includeCurrentSession: recallIn.includeCurrentSession === true,
    },
    capture: {
      enabled: captureIn.enabled !== false,
      assistant: captureIn.assistant !== false,
    },
    compression: {
      enabled: compressionIn.enabled !== false,
      digestChars: Number.isFinite(Number(compressionIn.digestChars)) ? Math.max(40, Math.min(1000, Number(compressionIn.digestChars))) : 180,
      fullMaxChars: Number.isFinite(Number(compressionIn.fullMaxChars)) ? Math.max(500, Math.min(100000, Number(compressionIn.fullMaxChars))) : 8000,
      fullMaxTotal: Number.isFinite(Number(compressionIn.fullMaxTotal)) ? Math.max(500, Math.min(120000, Number(compressionIn.fullMaxTotal))) : 12000,
      autoExpandItems: Number.isFinite(Number(compressionIn.autoExpandItems)) ? Math.max(1, Math.min(10, Number(compressionIn.autoExpandItems))) : 2,
    },
    glm: resolveGlmConfig({ ...(compressionIn.glm && typeof compressionIn.glm === 'object' ? compressionIn.glm : {}), ...(raw.glm && typeof raw.glm === 'object' ? raw.glm : {}) }),
  };
}

/**
 * 智能召回：本地 FTS 初筛候选池 →（已配置 GLM 时）GLM 相关性二次筛查与排序 → 预算打包。
 * 未配置 GLM / GLM 失败时回退本地排序，保证可用性。
 */
async function smartRecall(rt, query, opts) {
  const { store, glm, cfg } = rt;
  const g = cfg.glm;
  const localOnly = () => store.recall(query, opts);
  if (!g.enabled || !g.screenEnabled) return localOnly();
  if (rt.screenCooldownUntil && Date.now() < rt.screenCooldownUntil) return localOnly();
  let configured = false;
  try { configured = await glm.isConfigured(); } catch { configured = false; }
  if (!configured) return localOnly();
  const maxItemChars = Math.max(40, Math.min(4000, Number(opts.maxItemChars) || Math.min(360, Number(opts.maxChars) || 1000)));
  try {
    const collected = store.collectCandidates(query, {
      excludeSessionId: opts.excludeSessionId || null,
      includeCurated: opts.includeCurated !== false,
      maxItemChars,
    });
    const base = collected.candidates;
    if (!base.length) return { query: String(query ?? ''), tokens: collected.tokens, items: [], totalChars: 0, screened: true };
    const pool = base.slice(0, g.screenCandidates);
    const screened = await glm.screen(query, pool.map((c) => ({
      id: c.ref, kind: c.kind, role: c.role, date: c.date, text: c.digestText || c.snippet,
    })));
    if (!screened.length) return { query: String(query ?? ''), tokens: collected.tokens, items: [], totalChars: 0, screened: true };
    const byRef = new Map(pool.map((c) => [c.ref, c]));
    const ranked = [];
    for (const s of screened) {
      const c = byRef.get(s.id);
      if (c) ranked.push({ ...c, score: s.score, screenReason: s.reason || '', localScore: c.score, screened: true });
    }
    const packed = store.packRecall(query, collected.tokens, ranked, { ...opts, minScore: 0 });
    packed.screened = true;
    return packed;
  } catch (error) {
    rt.log(`glm screen failed, fallback to local: ${error?.message ?? error}`);
    // GLM 暂时不可用（超时/限流/报错）时冷却 2 分钟，期间直接走本地排序。
    rt.screenCooldownUntil = Date.now() + 120000;
    return localOnly();
  }
}

function safeWarn(ctx, message, error) {
  try {
    const logger = ctx?.logger ?? (typeof ctx?.get === 'function' ? ctx.get('logger') : null);
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`[solid-memory] ${message}${error ? `: ${error?.message ?? error}` : ''}`);
    }
  } catch {
    // 日志本身失败不影响主流程。
  }
}

/** 构建要注入本轮的上下文消息。source.kind 用自定义值，前端会渲染成 inject 类型的上下文。 */
function createSolidMemoryMessage(userMessage, items) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: typeof items === 'string' ? items : String(items?.text ?? '') }],
    source: {
      kind: SOURCE_KIND,
      recallFor: userMessage?.id ?? null,
      items: typeof items === 'string' ? 0 : (items?.items ?? 0),
      expanded: typeof items === 'string' ? 0 : (items?.expanded ?? 0),
    },
  };
}

function memoryLine(m) {
  const tags = m.tags ? ` | #${String(m.tags).replaceAll(',', ' #')}` : '';
  const date = formatDate(Number(m.updated_at || m.created_at));
  const digest = m.digest || makeDigest(m.content);
  return `#${m.id} [${date}${tags}] ${truncate(digest, 300)}（原文 ${String(m.content ?? '').length} 字符）`;
}

/** 把 readOriginal 的结果格式化成可读的完整原文块。 */
function formatOriginalRead(res) {
  if (!res.ok) return res.error;
  const meta = res.meta;
  const head = res.kind === 'memory'
    ? `[完整原文 | 固化记忆 ${res.ref} | #${res.id} | 类型:${meta.type} | ${meta.date}${meta.tags ? ` | 标签:${meta.tags}` : ''} | 共 ${res.totalChars} 字符，本次返回 ${res.returnedChars} 字符（offset ${res.offset}）]\n${res.content}`
    : `[完整原文 | 历史会话片段 ${res.ref} | #${res.id} | ${meta.date} | ${meta.role} | session=${meta.sessionId} seq=${meta.seq} | 共 ${res.totalChars} 字符，本次返回 ${res.returnedChars} 字符（offset ${res.offset}）]\n${res.content}`;
  if (res.truncated) {
    const next = res.nextOffset !== null
      ? `，可调用 solid_memory_read(ref="${res.ref}", offset=${res.nextOffset}) 继续读取`
      : '';
    return `${head}\n[原文未完整显示：共 ${res.totalChars} 字符，本次仅返回 ${res.returnedChars} 字符${next}]`;
  }
  return `${head}\n[原文结束]`;
}

function registerCommands(ctx, rt) {
  const { store, cfg, compressor } = rt;
  const disposers = [];

  disposers.push(ctx.commands.register({
    name: 'remember',
    description: '固化一条长期记忆，之后每轮对话会自动检索（可用 #标签）',
    input: { hint: '<要记住的内容> [#标签 ...]' },
    handler(invocation) {
      try {
        const { text, tags } = parseRememberInput(invocation.rawInput);
        if (!text) return { kind: 'error', text: '用法: /remember <要记住的内容> [#标签 ...]' };
        if (text.length > MAX_MEMORY_INPUT_CHARS) return { kind: 'error', text: `内容过长（最多 ${MAX_MEMORY_INPUT_CHARS} 字符），请精简后再固化。` };
        const res = store.saveMemory({
          content: text,
          kind: 'fact',
          tags,
          source: 'command:/remember',
          sessionId: invocation.agent?.session?.id ?? invocation.agent?.id ?? null,
          digestChars: cfg.compression.digestChars,
        });
        compressor.schedule();
        return {
          kind: 'success',
          text: res.deduped
            ? `已存在相同记忆，已刷新 #${res.id}（并更新索引）。`
            : `已固化记忆 #${res.id}：${truncate(text, 120)}`,
        };
      } catch (error) {
        return { kind: 'error', text: `固化失败: ${error?.message ?? error}` };
      }
    },
  }));

  disposers.push(ctx.commands.register({
    name: 'memories',
    description: '查看或搜索已固化的长期记忆（不带参数列出最近 20 条）',
    input: { hint: '[关键词]' },
    async handler(invocation) {
      try {
        const q = String(invocation.rawInput ?? '').trim();
        if (!q) {
          const list = store.listMemories({ limit: 20 });
          if (list.length === 0) return { kind: 'success', text: '尚无固化记忆。使用 /remember <内容> 添加。' };
          return { kind: 'success', text: `最近 ${list.length} 条固化记忆：\n${list.map(memoryLine).join('\n')}` };
        }
        const result = await rt.smartRecall(q, { maxItems: 10, maxChars: 3000, maxItemChars: 280, minScore: 0.55 });
        return { kind: 'success', text: `${store.formatRecallResult(result, { maxSnippetChars: 280 })}\n\n提示：查看完整原文可用 /memories 以外的 solid_memory_read 工具（M<id>/H<id>）。` };
      } catch (error) {
        return { kind: 'error', text: `查询失败: ${error?.message ?? error}` };
      }
    },
  }));

  disposers.push(ctx.commands.register({
    name: 'forget',
    description: '软删除一条固化记忆（按 id）',
    input: { hint: '<记忆 id>' },
    handler(invocation) {
      try {
        const raw = String(invocation.rawInput ?? '').trim().replace(/^#/, '');
        const id = Number(raw);
        if (!Number.isInteger(id) || id <= 0) return { kind: 'error', text: '用法: /forget <记忆 id>' };
        const ok = store.forgetMemory(id);
        return ok
          ? { kind: 'success', text: `已删除固化记忆 #${id}（软删除）。` }
          : { kind: 'success', text: `未找到处于有效状态的记忆 #${id}。` };
      } catch (error) {
        return { kind: 'error', text: `删除失败: ${error?.message ?? error}` };
      }
    },
  }));

  disposers.push(ctx.commands.register({
    name: 'memory-status',
    description: '查看固化记忆库状态：条数、摘要来源（GLM/本地）、GLM 连接与压缩队列',
    handler: async () => {
      try {
        const s = store.stats();
        let glmState = '未配置 API Key';
        if (cfg.glm.enabled) {
          try {
            const info = await rt.glm.describeKey({ ignoreEnabled: true });
            glmState = info.configured
              ? `已配置 Key（${info.source}，${info.masked}）；模型 ${cfg.glm.model} @ ${cfg.glm.baseURL}；语义筛查 ${cfg.glm.screenEnabled ? '开' : '关'}`
              : '未配置 API Key（回退本地摘要/排序）';
          } catch { glmState = '检测失败'; }
        } else {
          glmState = '已禁用（glm.enabled=false）';
        }
        const c = rt.compressor?.status?.();
        const lines = [
          `固化记忆：${s.memories} 条；历史片段：${s.observations} 条（用户 ${s.observationsByRole.user ?? 0} / 助手 ${s.observationsByRole.assistant ?? 0}）`,
          `摘要来源 — 记忆：${JSON.stringify(s.memoriesByDigestSource)}；历史：${JSON.stringify(s.observationsByDigestSource)}`,
          `原文总字符：${s.observationsFullChars}；摘要总字符：${s.observationsDigestChars}`,
          `GLM 压缩/筛查：${glmState}`,
          `语义压缩开关：${cfg.compression.enabled ? '开' : '关'}；设置文件：${cfg.settingsFile}`,
          `设置页入口：设置 → 固化记忆（或 GET ${'/solid-memory/api/state'}）`,
          `压缩队列：已处理 ${c?.processed ?? 0}，失败 ${c?.failed ?? 0}，批次数 ${c?.batches ?? 0}${c?.lastError ? `，最近错误：${c.lastError}` : ''}`,
        ];
        return { kind: 'success', text: lines.join('\n') };
      } catch (error) {
        return { kind: 'error', text: `状态查询失败: ${error?.message ?? error}` };
      }
    },
  }));

  return disposers;
}

function registerTools(ctx, rt) {
  const { store, cfg, compressor } = rt;
  const disposers = [];
  const output = {
    schema: { type: 'string' },
    render(_args, value) {
      return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
    },
  };

  disposers.push(ctx.tools.register({
    name: 'solid_memory_search',
    description: '在用户的固化记忆（memories）与历史会话片段（observations）中检索。默认只返回压缩摘要和引用（M<id>/H<id>）；若需要完整原文、代码、配置等细节，传 detail=true 直接取原文，或先看摘要再调用 solid_memory_read(ref="M1"/"H42")。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或问题' },
        limit: { type: 'integer', description: '返回条数，默认 6，最大 20' },
        detail: { type: 'boolean', description: '是否直接返回命中条目的完整原文（受 fullMaxChars/fullMaxTotal 限制），默认 false 仅返回压缩摘要' },
      },
      required: ['query'],
    },
    output,
    async execute(args) {
      try {
        const query = String(args?.query ?? '').trim();
        if (!query) return 'query 不能为空。';
        const limit = Math.max(1, Math.min(20, Number(args?.limit) || 6));
        const result = await rt.smartRecall(query, {
          maxItems: limit,
          maxChars: Math.max(1200, limit * 400),
          maxItemChars: 280,
          minScore: 0.55,
        });
        const detail = args?.detail === true || args?.expand === true;
        if (!detail) {
          const compact = store.formatRecallResult(result, { maxSnippetChars: 280 });
          if (!result.items.length) return compact;
          return `${compact}\n\n提示：以上是压缩摘要。需要完整原文/细节时，对指定条目调用 solid_memory_read(ref="M1"/"H42")，或直接用 detail=true 重新检索。`;
        }
        // detail=true：返回命中条目的完整原文（受预算限制）。
        const lines = [];
        let remaining = cfg.compression.fullMaxTotal;
        for (const it of result.items) {
          if (remaining <= 0) break;
          const limitChars = Math.min(cfg.compression.fullMaxChars, remaining);
          const read = store.readOriginal(it.ref, { maxChars: limitChars });
          if (!read.ok) continue;
          const text = formatOriginalRead(read);
          lines.push(text);
          remaining -= read.returnedChars;
        }
        return lines.length ? lines.join('\n\n') : '未找到可展开的原文。';
      } catch (error) {
        return `检索失败: ${error?.message ?? error}`;
      }
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'solid_memory_read',
    description: '读取固化记忆或历史会话片段的完整原文并注入上下文。自动召回只提供压缩摘要；当需要确认细节、原文、代码、配置、参数时调用本工具。ref 支持 M<id>（固化记忆）或 H<id>（历史片段）。原文很长时可按 offset 分段读取。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '记忆引用，如 "M1"（固化记忆）或 "H42"（历史片段）；多个引用可用逗号分隔' },
        offset: { type: 'integer', description: '从第几个字符开始读取，默认 0' },
        maxChars: { type: 'integer', description: '最多返回多少字符，默认使用配置 fullMaxChars；0 或省略时返回完整原文（上限 fullMaxChars）' },
      },
      required: ['ref'],
    },
    output,
    async execute(args) {
      try {
        const refs = String(args?.ref ?? '').split(/[,\s，]+/).map((s) => s.trim()).filter(Boolean);
        if (!refs.length) return 'ref 不能为空，例如 M1 或 H42。';
        const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
        const requested = Math.floor(Number(args?.maxChars) || 0);
        const maxChars = requested > 0 ? Math.min(requested, 100000) : cfg.compression.fullMaxChars;
        const lines = [];
        let remaining = cfg.compression.fullMaxTotal;
        for (const ref of refs) {
          if (remaining <= 0) { lines.push('（已达到本次原文总量上限 fullMaxTotal，请分批读取）'); break; }
          const read = store.readOriginal(ref, { offset, maxChars: Math.min(maxChars, remaining) });
          if (!read.ok) { lines.push(read.error); continue; }
          lines.push(formatOriginalRead(read));
          remaining -= read.returnedChars;
        }
        return lines.join('\n\n');
      } catch (error) {
        return `读取原文失败: ${error?.message ?? error}`;
      }
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'solid_memory_save',
    description: '把用户明确要求记住的事实、偏好、结论或长文档写入长期固化记忆（memories 表，完整原文保存）。只有用户显式要求记住、或明确确认值得长期保存时才调用；普通对话内容已自动捕获，无需重复保存。',
    parameters: {
      type: 'object',
      properties: {
        content: { type: 'string', description: '要固化的一句话事实/偏好/结论' },
        tags: { type: 'string', description: '可选，逗号或空格分隔的标签' },
      },
      required: ['content'],
    },
    output,
    async execute(args) {
      try {
        const content = String(args?.content ?? '').trim();
        if (!content) return 'content 不能为空。';
        const tags = String(args?.tags ?? '').split(/[,\s，]+/).filter(Boolean);
        const res = store.saveMemory({ content, kind: 'fact', tags, source: 'tool:solid_memory_save', digestChars: cfg.compression.digestChars });
        compressor.schedule();
        return res.deduped ? `已存在相同记忆 #${res.id}，已刷新索引。` : `已固化记忆 #${res.id}。`;
      } catch (error) {
        return `保存失败: ${error?.message ?? error}`;
      }
    },
  }));

  return disposers;
}

/** 在 profile 中安装时由 Cordis 调用。 */
export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(ctx, rawConfig);
  // 读取设置页保存的覆盖项（模型/地址/开关）。
  const savedSettings = loadSettingsFile(cfg.settingsFile);
  applySettingsToGlm(cfg.glm, cfg.compression, savedSettings);
  const store = new SolidMemoryStore(cfg.dbPath);
  let credentials = null;
  try { credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : null; } catch { credentials = null; }
  const glm = new GlmClient(cfg.glm, { credentials });
  glm.keyFilePath = path.join(path.dirname(cfg.dbPath), 'glm-api-key.txt');
  const rt = {
    store,
    cfg,
    glm,
    credentials,
    compressor: null,
    log: (message) => safeWarn(ctx, message),
  };
  rt.smartRecall = (query, opts) => smartRecall(rt, query, opts);
  const compressor = new GlmCompressor(store, glm, {
    digestChars: cfg.compression.digestChars,
    log: (message) => safeWarn(ctx, message),
  });
  rt.compressor = compressor;
  compressor.paused = cfg.compression.enabled === false;

  // 设置页 API（http://<DSH>/solid-memory/api/*）。
  registerSettingsRoutes(ctx, rt);
  __testHooks.lastRt = rt;

  // 1) 命令与工具注册（卸载时清理）。
  ctx.effect(() => {
    const disposers = [];
    try {
      disposers.push(...registerCommands(ctx, rt));
      disposers.push(...registerTools(ctx, rt));
    } catch (error) {
      for (const d of disposers.splice(0).reverse()) {
        try { d(); } catch { /* ignore */ }
      }
      throw error;
    }
    return () => {
      for (const d of disposers.splice(0).reverse()) {
        try { d(); } catch { /* ignore */ }
      }
    };
  }, 'solid-memory registrations');

  // 1.5) GLM 后台压缩队列 + 运行时生命周期（卸载时停止定时器并关闭数据库）。
  ctx.effect(() => {
    let wake = null;
    if (cfg.glm.enabled && cfg.glm.compressExisting) {
      compressor.start();
      // 每分钟兜底：若 API Key 是后来配置的，或上一轮因冷却/限流暂停，自动继续消化积压。
      wake = setInterval(() => { if (!compressor.stopped) compressor.start(); }, 60000);
      try { wake.unref?.(); } catch { /* ignore */ }
    }
    return () => {
      compressor.stop();
      if (wake) clearInterval(wake);
      try { store.close(); } catch { /* ignore */ }
    };
  }, 'solid-memory glm compression');

  // 2) 自动捕获：所有真实用户消息 + 每轮最终助手回复 -> observations。
  if (cfg.capture.enabled && typeof ctx.on === 'function') {
    const latestAssistant = new Map(); // sessionId -> { seq, time, turn, content }
    const sessionIdOf = (session) => String(session?.id ?? session?.header?.id ?? 'unknown');
    const cwdOf = (session) => session?.cwd ?? session?.header?.cwd ?? null;

    ctx.on('session/event', (session, event) => {
      try {
        if (!event || !event.type) return;
        const sid = sessionIdOf(session);
        if (event.type === 'turn/start') {
          latestAssistant.delete(sid);
          return;
        }
        if (event.type === 'user/message') {
          const data = event.data || {};
          // 只捕获真正由用户输入的消息（过滤 system-reminder / skill 目录 / 工具通知等合成消息）。
          if (data.role !== 'user' || data.source?.kind !== 'user') return;
          const text = extractText(data.content).trim();
          if (!text) return;
          const inserted = store.addObservation({
            sessionId: sid,
            seq: event.seq,
            role: 'user',
            content: text,
            cwd: cwdOf(session),
            createdAt: event.time ?? Date.now(),
          });
          if (inserted) compressor.schedule();
          return;
        }
        if (event.type === 'assistant/message') {
          const data = event.data || {};
          const msg = data.message || {};
          if (msg.role !== 'assistant') return;
          const text = extractText(msg.content).trim();
          if (!text) return;
          latestAssistant.set(sid, {
            seq: event.seq,
            time: event.time ?? Date.now(),
            turn: data.turn,
            content: text,
          });
          return;
        }
        if (event.type === 'turn/end') {
          if (!cfg.capture.assistant) return;
          const last = latestAssistant.get(sid);
          if (!last) return;
          if (last.turn !== undefined && event.data?.turn !== undefined && last.turn !== event.data.turn) return;
          latestAssistant.delete(sid);
          const inserted = store.addObservation({
            sessionId: sid,
            seq: last.seq,
            role: 'assistant',
            content: last.content,
            cwd: cwdOf(session),
            createdAt: last.time,
          });
          if (inserted) compressor.schedule();
        }
      } catch (error) {
        safeWarn(ctx, 'capture failed', error);
      }
    });
  }

  // 3) 自动召回：每条新的真实用户消息进入模型前，先检索固化记忆并注入一段受预算限制的上下文。
  if (cfg.recall.enabled && typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      try {
        if (!decision || decision.kind !== 'enter') return decision;
        if (payload?.signal?.aborted) return decision;
        const incoming = Array.isArray(decision.messages) ? decision.messages : [];
        if (incoming.length === 0) return decision;

        // 只对真实用户消息触发；跳过本插件自己注入的消息以及系统合成消息。
        const userMessages = incoming.filter((m) => m && m.role === 'user' && m.source?.kind === 'user');
        if (userMessages.length === 0) return decision;
        const userMessage = userMessages[userMessages.length - 1];
        const query = extractText(userMessage.content).trim();
        if (!query) return decision;

        // 同一消息已注入过（例如重试同一 step）则不重复注入。
        if (incoming.some((m) => m?.source?.kind === SOURCE_KIND && m?.source?.recallFor === userMessage.id)) return decision;

        const agent = payload.agent;
        const sessionId = String(agent?.session?.id ?? agent?.id ?? 'unknown');
        const result = await rt.smartRecall(query, {
          ...cfg.recall,
          excludeSessionId: cfg.recall.includeCurrentSession ? null : sessionId,
        });
        if (!result.items.length) return decision;

        // 分层：默认只注入压缩摘要；当用户明确要“详细/完整/原文/细节”时，
        // 自动把 top 命中的完整原文展开进上下文（受 fullMaxChars/fullMaxTotal 限制）。
        // 其他情况下，模型可在需要时调用 solid_memory_read(ref=...) 或 solid_memory_search(detail=true)。
        const expanded = [];
        if (cfg.compression.enabled && DETAIL_INTENT_RE.test(query)) {
          let remaining = cfg.compression.fullMaxTotal;
          for (const it of result.items.slice(0, cfg.compression.autoExpandItems)) {
            if (remaining <= 0) break;
            const maxChars = Math.min(cfg.compression.fullMaxChars, remaining);
            const read = store.readOriginal(it.ref, { maxChars });
            if (!read.ok) continue;
            expanded.push(read);
            remaining -= read.returnedChars;
          }
        }

        const block = formatRecallBlock(result, { expanded });
        if (!block) return decision;

        const contextMessage = createSolidMemoryMessage(userMessage, { text: block, items: result.items.length, expanded: expanded.length });
        const idx = incoming.lastIndexOf(userMessage);
        const messages = [...incoming.slice(0, idx + 1), contextMessage, ...incoming.slice(idx + 1)];
        return { ...decision, messages };
      } catch (error) {
        safeWarn(ctx, 'recall failed', error);
        return decision;
      }
    });
  }
}
