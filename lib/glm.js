// OpenAI 兼容 chat 接口客户端（默认智谱 GLM）：
//   默认 https://open.bigmodel.cn/api/paas/v4/chat/completions，模型 glm-4-flash（智谱标注免费）
//   也兼容 Z.ai：https://api.z.ai/api/paas/v4 或任何 OpenAI 兼容的 /chat/completions 端点
// 用途：
//   1) summarize* —— 把记忆/历史片段压缩成简洁的语义摘要（替代本地抽头 digest）
//   2) screen      —— 本地 FTS 初筛候选后，让模型做相关性二次筛查与排序
// 无 key / 失败时由调用方回退到本地规则。

const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/paas/v4';
const DEFAULT_MODEL = 'glm-4-flash';

export function resolveGlmConfig(raw) {
  const g = raw && typeof raw === 'object' ? raw : {};
  const num = (v, d, min, max) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Number(v))) : d);
  return {
    enabled: g.enabled !== false,
    baseURL: typeof g.baseURL === 'string' && g.baseURL.trim() ? g.baseURL.trim().replace(/\/+$/, '') : DEFAULT_BASE_URL,
    model: typeof g.model === 'string' && g.model.trim() ? g.model.trim() : DEFAULT_MODEL,
    credentialRef: typeof g.credentialRef === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(g.credentialRef.trim()) ? g.credentialRef.trim() : 'SOLID_MEMORY_API_KEY',
    apiKeyEnv: typeof g.apiKeyEnv === 'string' && g.apiKeyEnv.trim() ? g.apiKeyEnv.trim() : 'ZHIPU_API_KEY',
    apiKey: typeof g.apiKey === 'string' ? g.apiKey.trim() : '',
    timeoutMs: num(g.timeoutMs, 30000, 2000, 180000),
    maxInputChars: num(g.maxInputChars, 6000, 500, 30000),
    summaryMaxTokens: num(g.summaryMaxTokens, 512, 64, 4096),
    screenMaxTokens: num(g.screenMaxTokens, 512, 64, 4096),
    screenCandidates: num(g.screenCandidates, 16, 2, 40),
    concurrency: num(g.concurrency, 2, 1, 8),
    batchSize: num(g.batchSize, 6, 1, 20),
    compressExisting: g.compressExisting !== false,
    screenEnabled: g.screenEnabled !== false,
    screenMinScore: num(g.screenMinScore, 0.35, 0, 1),
  };
}

function clipMiddle(text, maxChars) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.72);
  const tail = Math.max(0, maxChars - head - 24);
  return `${s.slice(0, head)}\n…（中间省略）…\n${s.slice(s.length - tail)}`;
}

/** 从模型输出里提取 JSON（容忍 ```json 代码块、前后说明文字）。 */
function extractJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const candidates = [];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  candidates.push(raw);
  for (const c of candidates) {
    try { return JSON.parse(c); } catch { /* try next */ }
    for (const open of ['{', '[']) {
      const start = c.indexOf(open);
      const end = c.lastIndexOf(open === '{' ? '}' : ']');
      if (start >= 0 && end > start) {
        try { return JSON.parse(c.slice(start, end + 1)); } catch { /* next */ }
      }
    }
  }
  return null;
}

/** 容错解析：GLM 偶尔会输出损坏的 JSON（如把多个键写在 "digests" 对象外），
 *  直接从文本里提取 "ID":"摘要" 或 "ID": 摘要 形状的键值对，按候选 id 匹配。 */
function extractDigestPairs(text, items) {
  const raw = String(text ?? '');
  const byRef = new Map();
  const byNum = new Map();
  for (const it of items) {
    byRef.set(String(it.id).toUpperCase(), it.id);
    const m = String(it.id).match(/(\d+)$/);
    if (m) byNum.set(m[1], it.id);
  }
  const result = new Map();
  const re = /["']?([MHmh]?\d+)["']?\s*[:：]\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1].toUpperCase();
    let val = m[2]
      .replace(/\\n/g, ' ')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .replace(/\s+/g, ' ')
      .trim();
    if (!val) continue;
    let id = byRef.get(key);
    if (id === undefined && /^\d+$/.test(key)) id = byNum.get(key);
    if (id !== undefined && !result.has(id)) result.set(id, val);
  }
  return result;
}

export class GlmClient {
  /** @param {ReturnType<typeof resolveGlmConfig>} cfg @param {{credentials?:{resolve:(ref:string)=>Promise<{value:string}|undefined>}}} [opts] */
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.credentials = opts.credentials ?? null;
    this.keyFilePath = opts.keyFilePath ?? '';
    this.lastError = null;
    this.lastOkAt = 0;
    this.keyCache = null;
  }

  /**
   * 解析 API Key 并返回来源。顺序：
   *   1) 配置里的明文 apiKey（不推荐，仅兼容旧配置）
   *   2) DSH 凭证服务（设置页保存的 credentialRef，其次 apiKeyEnv）
   *   3) 进程环境变量
   *   4) 与数据库同目录的 glm-api-key.txt（旧版兼容）
   *   5) $DSH_HOME/.credentials.yaml 的 refs（供离线 CLI 脚本使用）
   * 每次调用都重新解析，运行中改 key 立即生效。
   * @returns {Promise<{value:string, source:string}>}
   */
  async resolveApiKeyInfo(options = {}) {
    const empty = { value: '', source: 'none' };
    if (!this.cfg.enabled && options.ignoreEnabled !== true) return empty;
    if (this.cfg.apiKey) return { value: this.cfg.apiKey, source: 'config' };

    // 2) DSH credentials 服务
    if (this.credentials && typeof this.credentials.resolve === 'function') {
      for (const ref of [this.cfg.credentialRef, this.cfg.apiKeyEnv]) {
        if (!ref) continue;
        try {
          const hit = await this.credentials.resolve(ref);
          if (hit && typeof hit.value === 'string' && hit.value.trim()) {
            return { value: hit.value.trim(), source: `credential:${ref}` };
          }
        } catch { /* try next */ }
      }
    }

    // 3) 进程环境
    const envNames = [...new Set([this.cfg.credentialRef, this.cfg.apiKeyEnv, 'SOLID_MEMORY_API_KEY', 'ZHIPU_API_KEY', 'Z_AI_API_KEY', 'GLM_API_KEY', 'BIGMODEL_API_KEY'].filter(Boolean))];
    for (const name of envNames) {
      const v = process.env[name];
      if (typeof v === 'string' && v.trim()) return { value: v.trim(), source: `env:${name}` };
    }

    const fs = await import('node:fs');
    const path = await import('node:path');

    // 4) 本地 key 文件（旧版兼容，一行 key）
    if (this.keyFilePath) {
      try {
        if (fs.existsSync(this.keyFilePath)) {
          const lines = fs.readFileSync(this.keyFilePath, 'utf8').split(/\r?\n/).map((l) => l.trim());
          const text = lines.find((l) => l && !l.startsWith('#')) ?? '';
          if (text) return { value: text, source: `file:${path.basename(this.keyFilePath)}` };
        }
      } catch { /* ignore */ }
    }

    // 5) $DSH_HOME/.credentials.yaml refs（离线 CLI 也能用设置页保存的 key）
    try {
      const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh');
      const file = path.join(home, '.credentials.yaml');
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const name of [this.cfg.credentialRef, this.cfg.apiKeyEnv].filter(Boolean)) {
          const m = text.match(new RegExp(`^\\s*${name}\\s*:\\s*['"]?([^'"\\s#]+)`, 'm'));
          if (m && m[1] && !/^(null|undefined)$/i.test(m[1])) {
            return { value: m[1].trim(), source: `credentials-yaml:${name}` };
          }
        }
      }
    } catch { /* ignore */ }
    return empty;
  }

  /** 每次操作前解析 key（可在运行中更新）。 */
  async resolveApiKey() {
    return (await this.resolveApiKeyInfo()).value;
  }

  /** 设置页展示用：是否已配置 + 来源 + 脱敏预览（绝不返回完整 key）。 */
  async describeKey(options = {}) {
    const info = await this.resolveApiKeyInfo(options);
    if (!info.value) return { configured: false, source: 'none', masked: '' };
    const v = info.value;
    const masked = v.length >= 14 ? `${v.slice(0, 4)}…${v.slice(-4)}` : '•'.repeat(Math.max(4, Math.min(12, v.length)));
    return { configured: true, source: info.source, masked };
  }

  /** 用当前配置发一条最小请求验证连通性（不写入摘要/不改数据）。 */
  async testConnection() {
    const started = Date.now();
    try {
      const reply = await this.chat([
        { role: 'system', content: 'You are a connectivity probe. Reply with the single word: pong' },
        { role: 'user', content: 'ping' },
      ], { maxTokens: 16, temperature: 0, timeoutMs: Math.min(this.cfg.timeoutMs, 25000) });
      return { ok: true, latencyMs: Date.now() - started, model: this.cfg.model, reply: String(reply).slice(0, 80) };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, model: this.cfg.model, error: String(error?.message ?? error) };
    }
  }

  async isConfigured() {
    return Boolean(await this.resolveApiKey());
  }

  /** 原始 chat/completions 调用。 */
  async chat(messages, { maxTokens = 512, temperature = 0.2, timeoutMs = this.cfg.timeoutMs } = {}) {
    const apiKey = await this.resolveApiKey();
    if (!apiKey) throw new Error('GLM API Key 未配置（请设置 ZHIPU_API_KEY 或配置 compression.glm.apiKey）');
    const url = `${this.cfg.baseURL}/chat/completions`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.cfg.model,
          messages,
          max_tokens: maxTokens,
          temperature,
          stream: false,
        }),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 400);
        try { const j = JSON.parse(text); msg = j?.error?.message || j?.message || msg; } catch { /* raw */ }
        const err = new Error(`GLM HTTP ${res.status}: ${msg}`);
        err.status = res.status;
        throw err;
      }
      let data;
      try { data = JSON.parse(text); } catch { throw new Error(`GLM 返回非 JSON: ${text.slice(0, 200)}`); }
      const content = data?.choices?.[0]?.message?.content;
      let out = '';
      if (typeof content === 'string') out = content;
      else if (Array.isArray(content)) out = content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
      if (!out.trim()) throw new Error('GLM 返回空内容');
      this.lastOkAt = Date.now();
      this.lastError = null;
      return out.trim();
    } catch (error) {
      this.lastError = error?.name === 'AbortError' ? new Error(`GLM 超时(${timeoutMs}ms)`) : error;
      throw this.lastError;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 压缩单条内容为摘要。 */
  async summarizeOne(content, { maxChars = 180, kind = 'memory' } = {}) {
    const text = clipMiddle(content, this.cfg.maxInputChars);
    const sys = `你是长期记忆库的压缩器。把给定内容压缩成不超过 ${maxChars} 字的中文摘要。硬性要求：
1) 保留专有名词、型号、版本号、IP/域名/路径、命令、参数值、数字、日期、结论与待办；
2) 明确区分已确认事实与推测；不要编造；
3) 去掉寒暄、重复和无关铺垫，不要输出解释、标题或 Markdown 代码块，只输出摘要正文。`;
    const user = `内容类型：${kind === 'history' ? '历史对话片段' : '固化记忆'}\n===== 原文 =====\n${text}`;
    const out = await this.chat([{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: this.cfg.summaryMaxTokens, temperature: 0.1 });
    return out.replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, Math.max(maxChars * 2, maxChars));
  }

  /** 批量压缩：items=[{id, text, kind}] -> Map<id, digest>。一次请求处理多条以节省调用次数。 */
  async summarizeBatch(items, { maxChars = 180 } = {}) {
    const parts = items.map((it, i) => {
      const text = clipMiddle(it.text, Math.max(400, Math.floor(this.cfg.maxInputChars / Math.max(1, items.length))));
      return `【条目${i + 1} | id=${it.id} | ${it.kind === 'history' ? '历史' : '记忆'}】\n${text}`;
    }).join('\n\n');
    const sys = `你是长期记忆库的压缩器。输入是多个编号条目，请为每个条目写一条不超过 ${maxChars} 字的中文摘要。
要求：保留专有名词、型号、版本、路径、命令、参数、数字与结论；区分事实与推测；不编造；去寒暄。
只输出 JSON，格式严格为：{"digests":{"<id>":"<摘要>","<id2>":"<摘要2>"}} ，不要输出其他文字。`;
    const out = await this.chat([{ role: 'system', content: sys }, { role: 'user', content: parts }], { maxTokens: this.cfg.summaryMaxTokens * Math.min(items.length, 4), temperature: 0.1 });
    const parsed = extractJson(out);
    const result = new Map();
    const obj = parsed?.digests && typeof parsed.digests === 'object' ? parsed.digests : parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    if (obj) {
      for (const it of items) {
        const v = obj[String(it.id)] ?? obj[it.id];
        if (typeof v === 'string' && v.trim()) result.set(it.id, v.trim().replace(/\s+/g, ' '));
      }
    }
    // 容错：GLM 偶尔输出损坏 JSON（键写到 digests 对象外面、缺逗号等），
    // 直接从文本按 "ID":"摘要" 形状提取能匹配上的条目。
    if (result.size < items.length) {
      const tolerant = extractDigestPairs(out, items);
      for (const [id, digest] of tolerant) {
        if (!result.has(id)) result.set(id, digest);
      }
    }
    if (result.size === 0) throw new Error('GLM 批量压缩输出无法解析为 JSON digests');
    return result;
  }

  /**
   * 智能检索筛查：给定用户查询与本地初筛候选，让 GLM 判断相关性并排序。
   * candidates: [{id, kind, date, text}] -> [{id, score}]（按相关度从高到低）
   */
  async screen(query, candidates) {
    if (!candidates.length) return [];
    const list = candidates.map((c, i) => `[${i + 1}] id=${c.id} | ${c.kind === 'memory' ? '固化记忆' : `历史-${c.role || ''}`} | ${c.date || ''}\n${clipMiddle(c.text, 420)}`).join('\n\n');
    const sys = `你是个人长期记忆的检索过滤器。根据用户的当前问题，从候选记忆中挑出真正相关、能帮助回答的条目。
规则：
- 只依据候选内容与问题的语义相关性判断，不要因为都出现“我/用户”等泛词就选；
- 与问题主题无关的候选必须排除；不确定的给低分或排除；
- 输出 JSON：{"results":[{"id":"<候选id>","score":0.0~1.0,"reason":"不超过20字"}]}，按 score 从高到低，最多返回 10 条；没有相关的返回 {"results":[]}。只输出 JSON。`;
    const user = `用户当前问题：\n${query}\n\n候选记忆（共 ${candidates.length} 条）：\n${list}`;
    const out = await this.chat([{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: this.cfg.screenMaxTokens, temperature: 0 });
    const parsed = extractJson(out);
    if (parsed === null || (typeof parsed === 'object' && !Array.isArray(parsed) && !Array.isArray(parsed.results))) {
      throw new Error('GLM 筛查输出无法解析为 JSON results');
    }
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.results) ? parsed.results : [];
    const byId = new Map(candidates.map((c) => [String(c.id), c]));
    const seen = new Set();
    const results = [];
    for (const r of arr) {
      const id = String(r?.id ?? '');
      if (!byId.has(id) || seen.has(id)) continue;
      const score = Number(r?.score);
      if (!Number.isFinite(score) || score < this.cfg.screenMinScore) continue;
      seen.add(id);
      results.push({ id, score, reason: typeof r?.reason === 'string' ? r.reason.slice(0, 40) : '' });
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, 10);
  }

  /**
   * 稳健批量压缩：先走 summarizeBatch（省调用次数）；若有缺失条目或整批失败，
   * 对未覆盖的条目逐条 summarizeOne 回退。返回 { digests:Map<id,string>, errors:[...] }。
   */
  async summarizeItems(items, { maxChars = 180 } = {}) {
    const result = new Map();
    const errors = [];
    if (items.length === 0) return { digests: result, errors };
    try {
      const batch = await this.summarizeBatch(items, { maxChars });
      for (const [id, d] of batch) result.set(id, d);
    } catch (error) {
      errors.push(String(error?.message ?? error));
    }
    for (const it of items) {
      if (result.has(it.id)) continue;
      try {
        const digest = await this.summarizeOne(it.text, { maxChars, kind: it.kind });
        if (digest) result.set(it.id, digest);
      } catch (error) {
        errors.push(`${it.id}: ${error?.message ?? error}`);
      }
    }
    return { digests: result, errors };
  }
}

export const GLM_DEFAULTS = { DEFAULT_BASE_URL, DEFAULT_MODEL };
