/**
 * dsh-solid-memory — 设置页（浏览器端，零构建 client bundle）。
 *
 * 通过 window.__ModuleLoader__ 注册惰性工厂，向 DSH 设置导航注册一个「固化记忆」条目。
 * 页面数据全部经本机 Host 路由 /solid-memory/api/* 读取与保存：
 *   GET  /solid-memory/api/state     当前设置 + 凭证状态 + 记忆库统计 + 压缩队列状态
 *   POST /solid-memory/api/save      保存设置；apiKey 只写入 DSH 凭证服务（不写配置文件）
 *   POST /solid-memory/api/test      用当前模型/地址/Key 发一条最小请求测试连通性
 *   POST /solid-memory/api/compress  立即开始压缩积压条目（后台队列，进度轮询 state）
 *
 * API Key 永远不会出现在本文件、settings.json 或任何响应里（只返回 configured/source/masked）。
 *
 * @module dsh-solid-memory/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-solid-memory',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const BASE = '/solid-memory/api';
    const STATE_URL = `${BASE}/state`;
    const SAVE_URL = `${BASE}/save`;
    const TEST_URL = `${BASE}/test`;
    const COMPRESS_URL = `${BASE}/compress`;
    const NS = 'solid-memory';

    const TEXT = {
      zh: {
        nav: '固化记忆',
        title: '固化记忆',
        intro: '这是本机长期记忆库的模型设置。记忆原文完整保存在本地 SQLite（FTS5 检索）；压缩摘要与智能筛查由你选择的 OpenAI 兼容聊天接口完成。未配置模型时自动回退到本地摘要 + 本地排序，功能照常可用。',
        modelTitle: '模型与接口',
        provider: '接口预设',
        providerHint: '选预设可一键填入 baseURL；也可以选“自定义”并填任意 OpenAI 兼容服务的 /v4 风格地址。',
        baseUrl: '接口地址（Base URL）',
        baseUrlHint: '请求会发到 <Base URL>/chat/completions，例如 https://open.bigmodel.cn/api/paas/v4',
        model: '模型 ID',
        modelHint: '可从下拉建议里选，也可以直接输入任意模型 ID（如 z-ai/glm-4.7-flash 或自定义部署名）。',
        keyTitle: 'API Key',
        keyState: '状态',
        keyConfigured: '已配置',
        keyMissing: '未配置',
        keySource: '来源',
        keyMasked: '当前值（脱敏）',
        keyInput: '新的 API Key',
        keyPlaceholder: '粘贴 API Key（留空表示保持不变）',
        keyPlaceholderConfigured: '已保存 ••••••••（留空表示保持不变）',
        keyHint: '保存时只会写入 DSH 凭证服务（环境变量名 SOLID_MEMORY_API_KEY，由 profile 凭据库托管），不写入插件配置文件。也可以改用环境变量 ZHIPU_API_KEY / SOLID_MEMORY_API_KEY 或与数据库同目录的 glm-api-key.txt。',
        keySave: '保存并应用',
        keyClear: '清除已保存的 Key',
        keySavedNotice: '已保存并立即生效。',
        keyClearConfirm: '清除 DSH 凭证服务里保存的 Key？（环境变量/旧密钥文件不受影响）',
        switchTitle: '压缩与检索',
        compressionLabel: '语义压缩：由模型为新记忆生成压缩摘要',
        compressionHint: '关闭后不再让模型生成新摘要，已有摘要仍可用于召回；原文始终完整保留。',
        screeningLabel: '智能筛查：召回前让模型从候选里筛选并排序',
        screeningHint: '本地先用 FTS 找候选，再交模型判断是否真正相关。模型判定都不相关则本轮不注入；模型不可用时自动回退本地排序。',
        digestChars: '每条摘要字数上限',
        screenCandidates: '筛查候选条数',
        screenCandidatesHint: '每次最多把多少条本地候选交给模型筛选（2–40）。',
        screenMinScore: '筛查最低相关度（0–1）',
        screenMinScoreHint: '低于此分的候选项会被丢弃。',
        statusTitle: '记忆库状态',
        memories: '固化记忆',
        observations: '历史片段',
        users: '用户消息',
        assistants: '助手回复',
        originalChars: '原文总字符',
        digestCharsSum: '摘要总字符',
        digestSources: '摘要来源',
        digestGlm: '模型摘要',
        digestLocal: '本地摘要',
        compressTitle: '后台压缩队列',
        processed: '已处理',
        failed: '失败',
        batches: '批次数',
        running: '运行中',
        idle: '空闲',
        lastError: '最近错误',
        noneError: '无',
        pendingCount: '待压缩',
        compressNow: '立即压缩',
        compressStarted: '已开始压缩待处理条目，稍后刷新查看进度。',
        compressNoKey: '未配置 API Key，无法压缩。',
        testButton: '测试连接',
        testing: '测试中…',
        testingOk: '连接成功',
        testingFail: '连接失败',
        testLatency: '耗时',
        testReply: '模型回复',
        refresh: '刷新',
        save: '保存并应用',
        saving: '保存中…',
        loading: '读取设置…',
        loadFailed: '读取设置失败',
        saveFailed: '保存失败',
        actionFailed: '操作失败',
        savedNotice: '已保存并立即生效。',
        seconds: '秒',
        unsavedHint: '修改后记得点“保存并应用”。',
      },
      en: {
        nav: 'Solid memory',
        title: 'Solid memory',
        intro: 'Model settings for the local long-term memory store. Original memories stay in a local SQLite database (FTS5 search); compressed digests and relevance screening use the OpenAI-compatible chat endpoint you choose. Without a configured model the plugin falls back to local digests and local ranking.',
        modelTitle: 'Model & endpoint',
        provider: 'Endpoint preset',
        providerHint: 'Pick a preset to fill the base URL, or choose Custom and enter any OpenAI-compatible base URL.',
        baseUrl: 'Base URL',
        baseUrlHint: 'Requests go to <Base URL>/chat/completions, e.g. https://open.bigmodel.cn/api/paas/v4',
        model: 'Model ID',
        modelHint: 'Pick a suggestion or type any model ID (e.g. z-ai/glm-4.7-flash or your own deployment name).',
        keyTitle: 'API key',
        keyState: 'Status',
        keyConfigured: 'Configured',
        keyMissing: 'Not configured',
        keySource: 'Source',
        keyMasked: 'Current value (masked)',
        keyInput: 'New API key',
        keyPlaceholder: 'Paste an API key (leave empty to keep the current one)',
        keyPlaceholderConfigured: 'Saved •••••••• (leave empty to keep)',
        keyHint: 'The key is stored only in the DSH credential service (reference SOLID_MEMORY_API_KEY), never in the plugin settings file. You can also use the SOLID_MEMORY_API_KEY / ZHIPU_API_KEY environment variables or a glm-api-key.txt file next to the database.',
        keySave: 'Save & apply',
        keyClear: 'Clear saved key',
        keySavedNotice: 'Saved and applied.',
        keyClearConfirm: 'Clear the key saved in the DSH credential service? (Environment variables and legacy key files are untouched.)',
        switchTitle: 'Compression & retrieval',
        compressionLabel: 'Semantic compression: let the model summarize new memories',
        compressionHint: 'When off, no new model digests are generated; existing digests still work and originals stay intact.',
        screeningLabel: 'Smart screening: let the model filter and rank candidates before recall',
        screeningHint: 'Local FTS gathers candidates first, then the model decides what is truly relevant. If nothing is relevant, nothing is injected; if the model fails, local ranking is used.',
        digestChars: 'Max digest length (chars)',
        screenCandidates: 'Screening candidates',
        screenCandidatesHint: 'How many local candidates are sent to the model per recall (2–40).',
        screenMinScore: 'Minimum relevance (0–1)',
        screenMinScoreHint: 'Candidates below this score are dropped.',
        statusTitle: 'Memory library',
        memories: 'Curated memories',
        observations: 'History snippets',
        users: 'User messages',
        assistants: 'Assistant replies',
        originalChars: 'Original chars',
        digestCharsSum: 'Digest chars',
        digestSources: 'Digest sources',
        digestGlm: 'Model digests',
        digestLocal: 'Local digests',
        compressTitle: 'Background compression queue',
        processed: 'Processed',
        failed: 'Failed',
        batches: 'Batches',
        running: 'Running',
        idle: 'Idle',
        lastError: 'Last error',
        noneError: 'none',
        pendingCount: 'Pending',
        compressNow: 'Compress now',
        compressStarted: 'Compression started; refresh later to see progress.',
        compressNoKey: 'No API key configured; cannot compress.',
        testButton: 'Test connection',
        testing: 'Testing…',
        testingOk: 'Connection OK',
        testingFail: 'Connection failed',
        testLatency: 'Latency',
        testReply: 'Reply',
        refresh: 'Refresh',
        save: 'Save & apply',
        saving: 'Saving…',
        loading: 'Reading settings…',
        loadFailed: 'Could not read settings',
        saveFailed: 'Saving failed',
        actionFailed: 'Action failed',
        savedNotice: 'Saved and applied.',
        seconds: 's',
        unsavedHint: 'Click "Save & apply" after editing.',
      },
    };

    function strings() {
      const lang = typeof navigator === 'object' && typeof navigator.language === 'string' ? navigator.language.toLowerCase() : 'en';
      return lang.startsWith('zh') ? TEXT.zh : TEXT.en;
    }

    const FIELD = {
      boxSizing: 'border-box', width: '100%', minWidth: 0, height: '32px', padding: '0 10px',
      border: '0.5px solid var(--dsw-alias-border-l4, #d4d4d4)', borderRadius: '8px',
      background: 'var(--dsw-alias-bg-layer-3, #ffffff)', color: 'var(--dsw-alias-label-primary, #17181a)',
      font: 'inherit', fontSize: '13px',
    };
    const CARD = {
      border: '0.5px solid var(--dsw-alias-border-l4, #d4d4d4)', borderRadius: '12px', padding: '14px 16px',
      background: 'var(--dsw-alias-bg-layer-2, #f7f8fa)', marginBottom: '14px',
    };
    const LABEL = { display: 'block', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, #5c6068)', marginBottom: '5px' };
    const TITLE = { margin: '0 0 10px', fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #17181a)' };
    const HINT = { margin: '6px 0 0', fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-tertiary, #8a8f99)' };
    const MUTED = { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #5c6068)' };
    const GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px' };

    function button(options) {
      const disabled = options.disabled === true;
      return h('button', {
        key: options.key, type: 'button',
        onClick: disabled ? undefined : options.onClick,
        disabled,
        style: {
          appearance: 'none', font: 'inherit', fontSize: '13px', lineHeight: 1.5, borderRadius: '8px',
          padding: '5px 14px', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.4 : 1,
          border: options.primary === true ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l2, #d3d5da)',
          background: options.primary === true ? 'var(--dsw-alias-label-primary, #17181a)' : 'transparent',
          color: options.primary === true ? 'var(--dsw-alias-bg-layer-3, #ffffff)' : 'var(--dsw-alias-label-secondary, #5c6068)',
          whiteSpace: 'nowrap',
        },
      }, options.label);
    }

    function field(label, control, hint, key) {
      return h('label', { key, style: { display: 'block', minWidth: 0 } }, [
        h('span', { key: 'l', style: LABEL }, label),
        control,
        hint === undefined ? null : h('p', { key: 'h', style: HINT }, hint),
      ]);
    }

    function input(value, onChange, options = {}) {
      return h('input', {
        type: options.type || 'text', value, placeholder: options.placeholder, list: options.list,
        spellCheck: false, autoComplete: options.autoComplete || 'off', disabled: options.disabled === true,
        min: options.min, max: options.max, step: options.step,
        onChange: (event) => onChange(event.target.value),
        style: { ...FIELD, ...(options.style || {}) },
      });
    }

    function checkbox(checked, onChange, label, disabled, key) {
      return h('label', { key, style: { display: 'flex', gap: '8px', alignItems: 'center', fontSize: '13px', margin: '8px 0 0' } }, [
        h('input', { key: 'cb', type: 'checkbox', checked: checked === true, disabled: disabled === true, onChange: (e) => onChange(e.target.checked) }),
        h('span', { key: 't' }, label),
      ]);
    }

    function draftFrom(config) {
      return {
        baseURL: config.baseURL,
        model: config.model,
        compressionEnabled: config.compressionEnabled === true,
        screeningEnabled: config.screeningEnabled === true,
        digestChars: config.digestChars,
        screenCandidates: config.screenCandidates,
        screenMinScore: config.screenMinScore,
      };
    }

    function MemorySettings() {
      const t = strings();
      const [state, setState] = React.useState(undefined);
      const [draft, setDraft] = React.useState(undefined);
      const [apiKey, setApiKey] = React.useState('');
      const [busy, setBusy] = React.useState(undefined);
      const [notice, setNotice] = React.useState(undefined);
      const [problem, setProblem] = React.useState(undefined);
      const [testResult, setTestResult] = React.useState(undefined);

      const load = React.useCallback(async () => {
        try {
          const response = await fetch(STATE_URL, { credentials: 'same-origin', cache: 'no-store' });
          if (!response.ok) throw new Error(`http-${response.status}`);
          const payload = await response.json();
          if (payload.ok !== true) throw new Error(payload.error || 'bad-state');
          setState(payload);
          setDraft(draftFrom(payload.config));
        } catch (error) {
          setProblem(`${t.loadFailed}: ${String(error && error.message ? error.message : error)}`);
        }
      }, [t]);

      React.useEffect(() => { void load(); }, [load]);

      // 压缩进行中或刚点了立即压缩：每 2 秒刷新一次状态。
      React.useEffect(() => {
        if (!state) return undefined;
        const running = state.compressor && (state.compressor.running === true || busy === 'compress' || busy === 'save');
        if (!running) return undefined;
        const timer = setTimeout(() => { void load(); }, 2000);
        return () => clearTimeout(timer);
      }, [state, busy, load]);

      const post = async (url, body) => {
        const response = await fetch(url, {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
        });
        return await response.json().catch(() => ({ ok: false, error: 'invalid-json' }));
      };

      const save = async () => {
        if (!draft) return;
        setBusy('save'); setProblem(undefined); setNotice(undefined);
        try {
          const body = { config: { ...draft, digestChars: Number(draft.digestChars), screenCandidates: Number(draft.screenCandidates), screenMinScore: Number(draft.screenMinScore) } };
          if (apiKey.trim().length > 0) body.apiKey = apiKey.trim();
          const payload = await post(SAVE_URL, body);
          if (payload.ok === false) { setProblem(`${t.saveFailed}: ${payload.error || ''}`); return; }
          setState(payload);
          setDraft(draftFrom(payload.config));
          setApiKey('');
          setNotice(t.savedNotice);
          if (Array.isArray(payload.problems) && payload.problems.length > 0) setProblem(payload.problems.join('；'));
        } catch (error) {
          setProblem(`${t.saveFailed}: ${String(error && error.message ? error.message : error)}`);
        } finally { setBusy(undefined); }
      };

      const clearKey = async () => {
        if (typeof window.confirm === 'function' && !window.confirm(t.keyClearConfirm)) return;
        setBusy('clear'); setProblem(undefined); setNotice(undefined);
        try {
          const payload = await post(SAVE_URL, { clearKey: true });
          if (payload.ok === false) { setProblem(`${t.saveFailed}: ${payload.error || ''}`); return; }
          setState(payload);
          setNotice(t.savedNotice);
          if (Array.isArray(payload.problems) && payload.problems.length > 0) setProblem(payload.problems.join('；'));
        } catch (error) {
          setProblem(`${t.saveFailed}: ${String(error && error.message ? error.message : error)}`);
        } finally { setBusy(undefined); }
      };

      const test = async () => {
        setBusy('test'); setProblem(undefined); setTestResult(undefined);
        try {
          const payload = await post(TEST_URL, {});
          setTestResult(payload);
        } catch (error) {
          setTestResult({ ok: false, error: String(error && error.message ? error.message : error) });
        } finally { setBusy(undefined); }
      };

      const compressNow = async () => {
        setBusy('compress'); setProblem(undefined); setNotice(undefined);
        try {
          const payload = await post(COMPRESS_URL, {});
          if (payload.ok !== true) { setProblem(`${t.actionFailed}: ${payload.error || ''}`); return; }
          setState((prev) => ({ ...prev, ...payload }));
          setNotice(`${t.compressStarted} (${t.pendingCount}: ${payload.pending})`);
        } catch (error) {
          setProblem(`${t.actionFailed}: ${String(error && error.message ? error.message : error)}`);
        } finally { setBusy(undefined); }
      };

      if (!state || !draft) {
        return h('div', { style: { maxWidth: '860px' } }, [
          h('p', { key: 'loading', style: MUTED }, state ? t.loading : (problem ? `${t.loadFailed}: ${problem}` : t.loading)),
        ]);
      }

      const d = state.stats || {};
      const c = state.compressor || {};
      const s = state.secrets || {};
      const presets = state.presets || { models: [], providers: [] };
      const providerMatch = presets.providers.find((p) => p.baseURL && p.baseURL.replace(/\/+$/, '') === String(draft.baseURL || '').replace(/\/+$/, ''));
      const providerValue = providerMatch ? providerMatch.id : 'custom';
      const draftKeys = ['baseURL', 'model', 'compressionEnabled', 'screeningEnabled', 'digestChars', 'screenCandidates', 'screenMinScore'];
      const dirty = draftKeys.some((k) => draft[k] !== state.config[k]) || apiKey.trim().length > 0;
      const rows = [];

      rows.push(h('h2', { key: 'title', style: { margin: '0 0 6px', fontSize: '18px' } }, t.title));
      rows.push(h('p', { key: 'intro', style: { margin: '0 0 14px', fontSize: '13px', lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary, #5c6068)' } }, t.intro));

      // ------------------------------------------------------------ model & endpoint
      rows.push(h('section', { key: 'model', style: CARD }, [
        h('h4', { key: 'h', style: TITLE }, t.modelTitle),
        field(t.provider, h('select', {
          value: providerValue, disabled: busy !== undefined,
          onChange: (event) => {
            const chosen = presets.providers.find((p) => p.id === event.target.value);
            if (chosen && chosen.baseURL) setDraft({ ...draft, baseURL: chosen.baseURL });
            else setDraft({ ...draft, baseURL: '' });
          },
          style: FIELD,
        }, [
          ...presets.providers.map((p) => h('option', { key: p.id, value: p.id }, p.label)),
          ...(providerValue === 'custom' && !presets.providers.some((p) => p.id === 'custom') ? [h('option', { key: 'custom', value: 'custom' }, 'Custom')] : []),
        ]), t.providerHint, 'provider'),
        h('div', { key: 'url', style: { marginTop: '12px' } }, [
          field(t.baseUrl, input(draft.baseURL, (value) => setDraft({ ...draft, baseURL: value }), {
            disabled: busy !== undefined, placeholder: 'https://open.bigmodel.cn/api/paas/v4',
          }), t.baseUrlHint, 'baseURL'),
        ]),
        h('div', { key: 'mid', style: { marginTop: '12px' } }, [
          field(t.model, h('div', { key: 'mrow' }, [
            input(draft.model, (value) => setDraft({ ...draft, model: value }), {
              disabled: busy !== undefined, list: 'solid-memory-model-presets', placeholder: 'glm-4-flash',
            }),
            h('datalist', { key: 'dl', id: 'solid-memory-model-presets' }, presets.models.map((m) => h('option', { key: m.value, value: m.value }, m.label || m.value))),
          ]), t.modelHint, 'model'),
        ]),
      ]));

      // ------------------------------------------------------------ API key
      rows.push(h('section', { key: 'key', style: CARD }, [
        h('h4', { key: 'h', style: TITLE }, `${t.keyTitle} · ${s.configured ? t.keyConfigured : t.keyMissing}`),
        s.configured
          ? h('div', { key: 'meta', style: { ...MUTED, marginBottom: '10px', lineHeight: 1.7 } }, [
              h('div', { key: 'source' }, `${t.keySource}: ${s.source}`),
              h('div', { key: 'masked' }, `${t.keyMasked}: ${s.masked}`),
            ])
          : h('p', { key: 'meta', style: { ...MUTED, marginBottom: '10px' } }, s.serviceAvailable === false ? 'credentials service unavailable' : t.keyMissing),
        field(t.keyInput, input(apiKey, setApiKey, {
          type: 'password', autoComplete: 'new-password', disabled: busy !== undefined,
          placeholder: s.configured ? t.keyPlaceholderConfigured : t.keyPlaceholder,
        }), t.keyHint, 'apiKey'),
        h('div', { key: 'row', style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } }, [
          button({ key: 'clear', label: t.keyClear, onClick: () => void clearKey(), disabled: busy !== undefined || !s.configured || s.source === 'none' }),
        ]),
      ]));

      // ------------------------------------------------------------ switches & params
      rows.push(h('section', { key: 'switch', style: CARD }, [
        h('h4', { key: 'h', style: TITLE }, t.switchTitle),
        checkbox(draft.compressionEnabled, (v) => setDraft({ ...draft, compressionEnabled: v }), t.compressionLabel, busy !== undefined || state.glmEnabled === false, 'comp'),
        h('p', { key: 'ch', style: HINT }, t.compressionHint),
        checkbox(draft.screeningEnabled, (v) => setDraft({ ...draft, screeningEnabled: v }), t.screeningLabel, busy !== undefined || state.glmEnabled === false, 'screen'),
        h('p', { key: 'sh', style: HINT }, t.screeningHint),
        h('div', { key: 'grid', style: { ...GRID, marginTop: '12px' } }, [
          field(t.digestChars, input(String(draft.digestChars), (v) => setDraft({ ...draft, digestChars: Number(v) || 0 }), {
            type: 'number', min: '40', max: '1000', disabled: busy !== undefined,
          }), undefined, 'digestChars'),
          field(t.screenCandidates, input(String(draft.screenCandidates), (v) => setDraft({ ...draft, screenCandidates: Number(v) || 0 }), {
            type: 'number', min: '2', max: '40', disabled: busy !== undefined,
          }), t.screenCandidatesHint, 'screenCandidates'),
          field(t.screenMinScore, input(String(draft.screenMinScore), (v) => setDraft({ ...draft, screenMinScore: Number(v) || 0 }), {
            type: 'number', min: '0', max: '1', step: '0.05', disabled: busy !== undefined,
          }), t.screenMinScoreHint, 'screenMinScore'),
        ]),
      ]));

      // ------------------------------------------------------------ actions
      rows.push(h('div', { key: 'actions', style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '14px' } }, [
        button({ key: 'save', label: busy === 'save' ? t.saving : t.save, onClick: () => void save(), primary: true, disabled: busy !== undefined }),
        button({ key: 'test', label: busy === 'test' ? t.testing : t.testButton, onClick: () => void test(), disabled: busy !== undefined }),
        button({ key: 'refresh', label: t.refresh, onClick: () => void load(), disabled: busy !== undefined }),
        dirty ? h('span', { key: 'dirty', style: { ...MUTED, color: 'var(--dsw-alias-state-warning-primary, #b45309)' } }, t.unsavedHint) : null,
      ]));

      if (notice !== undefined) rows.push(h('p', { key: 'notice', role: 'status', style: { margin: '0 0 12px', fontSize: '13px', color: 'var(--dsw-alias-state-success-primary, #16a34a)' } }, notice));
      if (problem !== undefined) rows.push(h('p', { key: 'problem', role: 'alert', style: { margin: '0 0 12px', fontSize: '13px', color: 'var(--dsw-alias-state-error-primary, #e5484d)' } }, String(problem)));

      if (testResult !== undefined) {
        rows.push(h('section', { key: 'testres', style: CARD }, [
          h('h4', { key: 'h', style: TITLE }, testResult.ok ? `✅ ${t.testingOk}` : `❌ ${t.testingFail}`),
          h('div', { key: 'body', style: { ...MUTED, lineHeight: 1.8, wordBreak: 'break-word' } },
            testResult.ok
              ? `${testResult.model} @ ${testResult.baseURL || state.config.baseURL} · ${t.testLatency} ${testResult.latencyMs}ms · ${t.testReply}: ${testResult.reply}`
              : String(testResult.error || 'unknown error')),
        ]));
      }

      // ------------------------------------------------------------ library stats
      const memSrc = d.memoriesByDigestSource || {};
      const obsSrc = d.observationsByDigestSource || {};
      rows.push(h('section', { key: 'status', style: CARD }, [
        h('h4', { key: 'h', style: TITLE }, t.statusTitle),
        h('div', { key: 'grid', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '10px' } },
          [
            [t.memories, d.memories],
            [t.observations, d.observations],
            [t.users, d.observationsByRole ? d.observationsByRole.user : 0],
            [t.assistants, d.observationsByRole ? d.observationsByRole.assistant : 0],
            [t.originalChars, d.observationsFullChars],
            [t.digestCharsSum, d.observationsDigestChars],
          ].map(([label, value]) => h('div', { key: label, style: { background: 'var(--dsw-alias-bg-layer-3, #ffffff)', border: '0.5px solid var(--dsw-alias-border-l4, #d4d4d4)', borderRadius: '8px', padding: '8px 10px' } }, [
            h('div', { key: 'l', style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f99)' } }, label),
            h('div', { key: 'v', style: { fontSize: '17px', fontWeight: 600, marginTop: '2px' } }, Number(value || 0).toLocaleString()),
          ]))),
        h('p', { key: 'src', style: { ...MUTED, marginTop: '10px' } }, `${t.digestSources}: ${t.digestGlm} — ${t.memories} ${memSrc.glm || 0} / ${t.observations} ${obsSrc.glm || 0}; ${t.digestLocal} — ${t.memories} ${memSrc.local || 0} / ${t.observations} ${obsSrc.local || 0}`),
        h('p', { key: 'path', style: { ...MUTED, marginTop: '4px', wordBreak: 'break-all' } }, state.dbPath),
      ]));

      // ------------------------------------------------------------ compression queue
      rows.push(h('section', { key: 'queue', style: CARD }, [
        h('h4', { key: 'h', style: TITLE }, `${t.compressTitle} · ${c.running ? t.running : t.idle}`),
        h('div', { key: 'lines', style: { ...MUTED, lineHeight: 1.9 } }, [
          h('div', { key: 'l1' }, `${t.pendingCount}: ${c.pending ?? '…'} · ${t.processed}: ${c.processed || 0} · ${t.failed}: ${c.failed || 0} · ${t.batches}: ${c.batches || 0}${c.cooldownMs > 0 ? ` · cooldown ${Math.ceil(c.cooldownMs / 1000)}${t.seconds}` : ''}`),
          h('div', { key: 'l2' }, `${t.lastError}: ${c.lastError || t.noneError}`),
        ]),
        h('div', { key: 'row', style: { display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap' } }, [
          button({ key: 'go', label: busy === 'compress' ? t.testing : t.compressNow, onClick: () => void compressNow(), disabled: busy !== undefined || !s.configured || draft.compressionEnabled === false }),
        ]),
      ]));

      return h('div', { style: { display: 'flex', flexDirection: 'column', maxWidth: '860px' }, 'data-dsh-solid-memory': '' }, rows);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: 'solid-memory', order: 120, label: () => strings().nav, locale: NS },
          MemorySettings,
        ));
      },
    };
  },
});
