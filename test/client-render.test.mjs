// 设置页组件渲染冒烟测试：用最小 hook runner 驱动 client.js 的 MemorySettings，
// 验证注册到 settings.section、能从 /state 读取并渲染全部区块，且不泄露明文 Key。
import test from 'node:test';
import assert from 'node:assert/strict';

const hooks = { state: [], effects: [] };
let cursor = 0;
function createElement(type, props, ...children) {
  return { type, props: { ...(props || {}), children: children.flat(Infinity) } };
}
const React = {
  createElement,
  useState(init) {
    const i = cursor++;
    if (!(i in hooks.state)) hooks.state[i] = typeof init === 'function' ? init() : init;
    return [hooks.state[i], (v) => { hooks.state[i] = typeof v === 'function' ? v(hooks.state[i]) : v; }];
  },
  useCallback(fn) { cursor++; return fn; },
  useEffect(fn) { cursor++; hooks.effects.push(fn); },
  useMemo(fn) { cursor++; return fn(); },
  useRef(v) { const i = cursor++; if (!(i in hooks.state)) hooks.state[i] = { current: v }; return hooks.state[i]; },
};

const statePayload = {
  ok: true,
  config: { baseURL: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', compressionEnabled: true, screeningEnabled: true, digestChars: 180, screenCandidates: 16, screenMinScore: 0.35, credentialRef: 'SOLID_MEMORY_API_KEY' },
  presets: {
    models: [{ value: 'glm-4-flash', label: 'GLM-4-Flash' }, { value: 'glm-4.7-flash', label: 'GLM-4.7-Flash' }],
    providers: [{ id: 'zhipu-cn', label: '智谱', baseURL: 'https://open.bigmodel.cn/api/paas/v4' }, { id: 'custom', label: '自定义', baseURL: '' }],
  },
  settingsFile: 'D:/x/solid-memory.settings.json',
  dbPath: 'D:/x/solid-memory.db',
  glmEnabled: true,
  stats: { memories: 3, observations: 853, observationsByRole: { user: 433, assistant: 420 }, observationsFullChars: 509531, observationsDigestChars: 38837, observationsByDigestSource: { glm: 853 }, memoriesByDigestSource: { glm: 3 } },
  compressor: { processed: 800, failed: 2, batches: 140, lastError: null, running: false, cooldownMs: 0, pending: 0 },
  secrets: { serviceAvailable: true, credentialRef: 'SOLID_MEMORY_API_KEY', configured: true, source: 'credential:SOLID_MEMORY_API_KEY', masked: 'sk-t…6789' },
};

function collect(tree, predicate, acc = []) {
  if (!tree || typeof tree !== 'object') return acc;
  if (Array.isArray(tree)) { tree.forEach((t) => collect(t, predicate, acc)); return acc; }
  if (predicate(tree)) acc.push(tree);
  if (tree.props) collect(tree.props.children, predicate, acc);
  return acc;
}
function textOf(tree) {
  let s = '';
  const walk = (n) => {
    if (n === null || n === undefined || n === false) return;
    if (typeof n === 'string' || typeof n === 'number') { s += `${String(n)} `; return; }
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.props) walk(n.props.children);
  };
  walk(tree);
  return s;
}

test('settings page component registers and renders model/key/status sections', async () => {
  globalThis.window = { __ModuleLoader__: { load(mod) { globalThis.__loaded = mod; } }, confirm: () => true };
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true });
  let fetchCalls = 0;
  globalThis.fetch = async (url) => { fetchCalls += 1; return { ok: true, status: 200, json: async () => (String(url).endsWith('/state') ? statePayload : { ok: true }) }; };

  await import('../client.js');
  const mod = globalThis.__loaded;
  assert.ok(mod && mod.id === 'dsh-solid-memory', 'client module registered under package name');
  const exp = mod.factory((name) => { if (name === 'react') return React; throw new Error(`unexpected require ${name}`); });
  let registered;
  exp.apply({ slots: { inject(_name, fn) { fn(); }, register(opts, comp) { registered = { opts, comp }; return () => {}; } } });
  assert.equal(registered.opts.name, 'settings.section');
  assert.equal(registered.opts.id, 'solid-memory');
  assert.equal(typeof registered.opts.label, 'function');

  const render = () => { cursor = 0; hooks.effects = []; const tree = registered.comp(); return { tree, effects: hooks.effects.slice() }; };
  let out = render();
  assert.match(textOf(out.tree), /读取设置|Reading/);
  await out.effects[0](); // 触发 load()
  await new Promise((r) => setTimeout(r, 10));
  out = render();
  const text = textOf(out.tree);
  for (const expected of ['固化记忆', '模型与接口', 'API Key', '记忆库状态', '后台压缩队列', '智能筛查', 'sk-t…6789']) {
    assert.ok(text.includes(expected), `rendered page missing: ${expected}`);
  }
  const inputs = collect(out.tree, (n) => n.type === 'input' || n.type === 'select');
  assert.ok(inputs.some((i) => i.props.value === 'glm-4-flash'), 'model input has current model');
  assert.ok(inputs.some((i) => i.props.value === 'https://open.bigmodel.cn/api/paas/v4'), 'baseURL input has current endpoint');
  assert.ok(inputs.some((i) => i.props.type === 'password'), 'API key field is a password input');
  assert.ok(!text.includes('sk-test') && !text.includes('fd4fa17c'), 'no raw secret rendered');
  assert.ok(fetchCalls >= 1);
  const buttons = collect(out.tree, (n) => n.type === 'button').map((b) => b.props.children.flat(Infinity).join(''));
  assert.ok(buttons.includes('保存并应用'));
  assert.ok(buttons.includes('测试连接'));
  assert.ok(buttons.includes('立即压缩'));
});
