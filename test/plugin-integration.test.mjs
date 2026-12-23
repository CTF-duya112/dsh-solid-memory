import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHarness, tmpDb, userMsg } from './helpers.mjs';

test('registers commands and tools', () => {
  const h = makeHarness(tmpDb());
  assert.deepEqual([...h.commands.keys()].sort(), ['forget', 'memories', 'memory-status', 'remember']);
  assert.deepEqual([...h.tools.keys()].sort(), ['solid_memory_read', 'solid_memory_save', 'solid_memory_search']);
  const search = h.tools.get('solid_memory_search');
  assert.equal(search.parameters.type, 'object');
  assert.deepEqual(search.parameters.required, ['query']);
  assert.equal(search.output.schema.type, 'string');
  const read = h.tools.get('solid_memory_read');
  assert.deepEqual(read.parameters.required, ['ref']);
});

test('/remember, /memories, /forget round trip', async () => {
  const h = makeHarness(tmpDb());
  const remember = h.commands.get('remember');
  const res = await remember.handler({ rawInput: '用户喜欢喝东方树叶乌龙茶 #偏好 #饮料', agent: { session: { id: 's1' } } });
  assert.equal(res.kind, 'success');
  assert.match(res.text, /已固化记忆 #\d+/);
  const listed = await h.commands.get('memories').handler({ rawInput: '' });
  assert.match(listed.text, /东方树叶乌龙茶/);
  assert.match(listed.text, /偏好/);
  const searched = await h.commands.get('memories').handler({ rawInput: '乌龙茶' });
  assert.match(searched.text, /固化记忆 #/);
  const idMatch = res.text.match(/#(\d+)/);
  assert.ok(idMatch);
  const forgot = await h.commands.get('forget').handler({ rawInput: idMatch[1] });
  assert.equal(forgot.kind, 'success');
  const after = await h.commands.get('memories').handler({ rawInput: '' });
  assert.doesNotMatch(after.text, /东方树叶乌龙茶/);
});

test('solid_memory_save / solid_memory_search tools', async () => {
  const h = makeHarness(tmpDb());
  const save = h.tools.get('solid_memory_save');
  const saved = await save.execute({ content: '工具测试：蓝鲸项目的熔断阈值是 42 毫秒', tags: '项目,阈值' }, {});
  assert.match(saved, /已固化记忆 #\d+/);
  const dup = await save.execute({ content: '工具测试：蓝鲸项目的熔断阈值是 42 毫秒' }, {});
  assert.match(dup, /已存在相同记忆/);
  const search = h.tools.get('solid_memory_search');
  const out = await search.execute({ query: '蓝鲸项目熔断阈值' }, {});
  assert.match(out, /42 毫秒/);
  assert.match(out, /固化记忆 #/);
});

test('auto capture observations + pre-step recall injects context for a new session', async () => {
  const h = makeHarness(tmpDb());
  const sessionEvent = h.listeners.get('session/event')[0];
  const preStep = h.listeners.get('agent/pre-step')[0];

  // old session dialogue captured
  const oldSession = { id: 'old-session', cwd: 'D:\\work' };
  sessionEvent(oldSession, { type: 'user/message', seq: 1, time: Date.now(), data: userMsg('u-old', '我的秘密代号是银河小鲤鱼，部署在火星基地。') });
  // system synthetic message must NOT be captured
  sessionEvent(oldSession, { type: 'user/message', seq: 2, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '系统提醒，不应被捕获' }], source: { kind: 'system-reminder' } } });
  sessionEvent(oldSession, { type: 'assistant/message', seq: 3, time: Date.now(), data: { turn: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: '已收到你的代号：银河小鲤鱼。' }] } } });
  sessionEvent(oldSession, { type: 'turn/end', seq: 4, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });

  // new session: user message captured, then pre-step proposes step with that message
  const newSession = { id: 'new-session', cwd: 'D:\\work' };
  const msg = userMsg('u-new', '我之前设置的秘密代号是什么？部署在哪里？');
  sessionEvent(newSession, { type: 'user/message', seq: 10, time: Date.now(), data: msg });
  const decision = { kind: 'enter', messages: [msg], startsRequestSeries: true };
  const result = await preStep({ agent: { id: 'new-session', session: newSession }, messages: [msg], turn: 1, step: 1, signal: { aborted: false } }, async () => decision);
  assert.equal(result.kind, 'enter');
  assert.equal(result.startsRequestSeries, true, 'other decision fields preserved');
  const injected = result.messages.filter((m) => m.source?.kind === 'solid-memory');
  assert.equal(injected.length, 1, 'exactly one memory context message');
  assert.equal(injected[0].role, 'user');
  assert.match(injected[0].content[0].text, /^<system-reminder>/);
  assert.match(injected[0].content[0].text, /银河小鲤鱼/);
  assert.equal(injected[0].source.recallFor, 'u-new');
  assert.ok(result.messages.indexOf(injected[0]) > result.messages.indexOf(msg), 'inserted after triggering user message');

  // same message already has injected context -> no duplicate
  const again = await preStep({ agent: { id: 'new-session', session: newSession }, messages: result.messages, turn: 1, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: result.messages }));
  assert.equal(again.messages.filter((m) => m.source?.kind === 'solid-memory').length, 1);

  // runtime-context message must not trigger injection
  const sysMsg = { id: 'u-sys', role: 'user', content: [{ type: 'text', text: '银河小鲤鱼在哪里？' }], source: { kind: 'runtime-context' } };
  const noInject = await preStep({ agent: { id: 'new-session', session: newSession }, messages: [sysMsg], turn: 2, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [sysMsg] }));
  assert.equal(noInject.messages.length, 1);
  assert.equal(noInject.messages[0].id, 'u-sys');

  // rejected decision passes through unchanged
  const rejected = await preStep({ agent: { id: 'new-session', session: newSession }, messages: [msg], turn: 1, step: 1, signal: { aborted: false } }, async () => ({ kind: 'reject' }));
  assert.deepEqual(rejected, { kind: 'reject' });

  // recall from curated memory also works
  await h.tools.get('solid_memory_save').execute({ content: '用户最喜欢的编辑器是 Neovim，配置目录在 D:/dotfiles/nvim', tags: '偏好' }, {});
  const msg2 = userMsg('u-new2', '我最喜欢的编辑器是什么？');
  const res2 = await preStep({ agent: { id: 'new-session', session: newSession }, messages: [msg2], turn: 3, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [msg2] }));
  const inj2 = res2.messages.filter((m) => m.source?.kind === 'solid-memory');
  assert.equal(inj2.length, 1);
  assert.match(inj2[0].content[0].text, /Neovim/);
});

test('compression: compact recall by default, full original on detail or solid_memory_read', async () => {
  const h = makeHarness(tmpDb());
  const save = h.tools.get('solid_memory_save');
  const search = h.tools.get('solid_memory_search');
  const read = h.tools.get('solid_memory_read');

  // 长内容：全文 > digest > 摘要召回上限
  const longBody = '蓝鲸项目部署手册：' + '第一段详细配置：'.repeat(20) + ' 关键参数 THRESHOLD=42，CIPHER=ALPHA-OMEGA，审批人=老王，回滚地址=https://internal.example/rollback。' + '补充说明：'.repeat(50);
  const saved = await save.execute({ content: longBody, tags: '项目,手册' }, {});
  const idMatch = saved.match(/#(\d+)/);
  assert.ok(idMatch, 'saved memory id');
  const ref = `M${idMatch[1]}`;

  // 默认搜索：只返回压缩摘要 + 引用提示，不含完整原文尾部
  const compact = await search.execute({ query: '蓝鲸项目 部署手册' }, {});
  assert.match(compact, new RegExp(ref));
  assert.match(compact, /压缩摘要/);
  assert.match(compact, /solid_memory_read/);
  assert.ok(!compact.includes('补充说明：补充说明：补充说明：补充说明：补充说明：补充说明：'), 'compact result must not dump full body');

  // detail=true：直接返回完整原文（含尾部）
  const detailed = await search.execute({ query: '蓝鲸项目 部署手册', detail: true }, {});
  assert.match(detailed, /完整原文/);
  assert.match(detailed, /回滚地址=https:\/\/internal\.example\/rollback/);
  assert.ok(detailed.includes('补充说明：'.repeat(40)), 'full body tail present');

  // solid_memory_read：读取完整原文，可分段
  const first = await read.execute({ ref, maxChars: 120 }, {});
  assert.match(first, /完整原文/);
  assert.match(first, /蓝鲸项目部署手册/);
  assert.match(first, /offset=120/);
  const full = await read.execute({ ref }, {});
  assert.ok(full.includes(longBody.trim()), 'read returns exact full original');
  assert.match(full, /原文结束/);
});

test('auto-expand: user asking for 详细/完整/原文 triggers full original injection', async () => {
  const h = makeHarness(tmpDb());
  await h.tools.get('solid_memory_save').execute({
    content: '火星基地后勤条例：' + '补充条款。'.repeat(80) + ' 最终条款编号=Z99-END。',
    tags: '火星基地',
  }, {});
  const preStep = h.listeners.get('agent/pre-step')[0];
  const session = { id: 's-expand' };

  // 普通提问：只注入压缩摘要，不自动注入完整原文
  const plainMsg = userMsg('u-plain', '火星基地后勤条例是什么？');
  const plainRes = await preStep({ agent: { id: 's-expand', session }, messages: [plainMsg], turn: 1, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [plainMsg] }));
  const plainInjected = plainRes.messages.find((m) => m.source?.kind === 'solid-memory');
  assert.ok(plainInjected);
  assert.match(plainInjected.content[0].text, /压缩摘要/);
  assert.equal(plainInjected.source.expanded, 0);
  assert.ok(!plainInjected.content[0].text.includes('最终条款编号=Z99-END'), 'plain query should stay compressed');

  // 问“详细/原文”：自动展开完整原文
  const detailMsg = userMsg('u-detail', '把火星基地后勤条例的完整原文详细发给我');
  const detailRes = await preStep({ agent: { id: 's-expand', session }, messages: [detailMsg], turn: 2, step: 1, signal: { aborted: false } }, async () => ({ kind: 'enter', messages: [detailMsg] }));
  const detailInjected = detailRes.messages.find((m) => m.source?.kind === 'solid-memory');
  assert.ok(detailInjected);
  assert.equal(detailInjected.source.expanded, 1);
  assert.match(detailInjected.content[0].text, /已自动展开以下完整原文/);
  assert.match(detailInjected.content[0].text, /最终条款编号=Z99-END/);
});

test('store: long observation is kept full while digest stays compressed', async () => {
  const db = tmpDb();
  const h = makeHarness(db);
  const sessionEvent = h.listeners.get('session/event')[0];
  const body = '长历史回复：' + '细节'.repeat(2500) + ' 结尾标记 END-OF-LONG-REPLY';
  assert.ok(body.length > 5000);
  sessionEvent({ id: 'long-s' }, { type: 'assistant/message', seq: 7, time: Date.now(), data: { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: body }] } } });
  sessionEvent({ id: 'long-s' }, { type: 'turn/end', seq: 8, time: Date.now(), data: { turn: 3 } });
  // Reopen store via tool? Use store module directly to inspect DB.
  const { SolidMemoryStore } = await import('../lib/store.js');
  const store = new SolidMemoryStore(db);
  try {
    const row = store.db.prepare('SELECT id, content, digest FROM observations WHERE session_id = ? AND seq = 7').get('long-s');
    assert.ok(row, 'observation captured');
    assert.ok(row.content.endsWith('END-OF-LONG-REPLY'), 'full content preserved');
    assert.ok(row.digest.length < 400, 'digest compressed');
    const read = store.readOriginal(`H${row.id}`);
    assert.ok(read.ok && read.content.endsWith('END-OF-LONG-REPLY'));
  } finally { store.close(); }
});
