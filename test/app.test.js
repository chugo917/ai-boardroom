import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { AdapterError } from '../src/adapters/base.js';
import { createClaudeCode, subscriptionEnv } from '../src/adapters/claude-code.js';
import { createSimulated } from '../src/adapters/simulated.js';
import { KEEP_RECENT } from '../src/context.js';
import { Engine, findMentions } from '../src/engine.js';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';

/** A room whose members answer with "<name> <n>"; `behave` can override one call. */
function setup({ names = ['甲', '乙'], mode = 'auto', behave } = {}) {
  const store = new Store(':memory:');
  const calls = [];
  const fake = {
    id: 'fake', models: [{ id: 'x' }], summaryModel: 'mini',
    status: async () => ({ state: 'online' }),
    async generate(req) {
      calls.push(req);
      const special = await behave?.(req, calls.length);
      const text = special ?? (req.model === 'mini' ? '摘要内容' : `回复${calls.length}`);
      req.onDelta?.(text);
      return { text, tokensIn: 1, tokensOut: 1 };
    },
  };
  const engine = new Engine({ store, adapters: new Map([['fake', fake]]) });
  const room = store.createRoom('测试');
  store.updateRoom(room.id, { mode });
  const members = names.map((name) => store.addMember(room.id, { name, adapter: 'fake', model: 'x' }));
  const said = () => store.messages(room.id).filter((m) => m.authorType === 'ai').map((m) => m.authorName);
  return { store, engine, room, members, calls, said };
}
const untilAborted = (signal) => new Promise((_, reject) =>
  signal.addEventListener('abort', () => reject(new AdapterError('aborted', 'x'))));
const tick = () => new Promise((r) => setTimeout(r, 10));

test('mentions: order, longest name, everyone', () => {
  const ms = [{ name: 'Claude' }, { name: 'Claude2' }, { name: '乙' }];
  assert.deepEqual(findMentions('@乙 和 @Claude2 看看', ms).map((m) => m.name), ['乙', 'Claude2']);
  assert.equal(findMentions('@所有人', ms).length, 3);
  assert.equal(findMentions('没有点名', ms).length, 0);
});

test('auto mode alternates and stops at 3 turns; the last one concludes', async () => {
  const t = setup();
  t.engine.userMessage(t.room.id, '讨论一下');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙', '甲']);
  assert.match(t.calls[2].prompt, /结论/);
  assert.equal(t.store.messages(t.room.id).at(-1).kind, 'conclusion');
  assert.doesNotMatch(t.calls[1].prompt, /结论/);
  assert.equal(t.engine.snapshot(t.room.id).run, null);
});

test('manual mode: one real AI answers, or the named one', async () => {
  const t = setup({ mode: 'manual' });
  t.engine.adapters.set('sim', { ...createSimulated(), id: 'sim' });
  t.store.db.prepare("UPDATE members SET adapter = 'sim' WHERE id = ?").run(t.members[0].id);
  t.engine.userMessage(t.room.id, '大家好');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['乙']); // 甲 is scripted
  t.store.addMember(t.room.id, { name: '丙', adapter: 'fake', model: 'x' });
  t.engine.userMessage(t.room.id, '@丙 你说');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['乙', '丙']);
});

test('the host stays out of the debate and concludes', async () => {
  const t = setup({ names: ['甲', '主持', '乙'] });
  t.store.updateMember(t.members[1].id, { host: true });
  t.store.updateRoom(t.room.id, { maxTurns: 4 });
  t.engine.userMessage(t.room.id, '讨论');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙', '甲', '主持']);
  t.engine.conclude(t.room.id);
  await t.engine.idle(t.room.id);
  assert.equal(t.said().at(-1), '主持');
  t.store.updateRoom(t.room.id, { mode: 'manual' });
  t.engine.userMessage(t.room.id, '再问一句');
  await t.engine.idle(t.room.id);
  assert.equal(t.said().at(-1), '甲');
});

test('databases from the first version are upgraded', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'boardroom-')), 'old.db');
  const old = new Store(file);
  const room = old.createRoom('旧');
  old.addMember(room.id, { name: '甲', adapter: 'fake' });
  old.db.exec('ALTER TABLE rooms DROP COLUMN auto_name; ALTER TABLE members DROP COLUMN host; ALTER TABLE messages DROP COLUMN kind');
  old.close();
  const store = new Store(file);
  assert.equal(store.members(room.id)[0].host, false);
  assert.equal(store.addMessage(room.id, { authorType: 'user', authorName: '用户', text: 'x' }).kind, '');
  store.close();
});

test('an AI can hand over to another AI with @', async () => {
  const t = setup({ names: ['甲', '乙', '丙'], behave: (_, n) => (n === 1 ? '@丙 你怎么看' : undefined) });
  t.engine.userMessage(t.room.id, '开始');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said().slice(0, 2), ['甲', '丙']);
});

test('pause stops the reply, resume takes the turn again', async () => {
  const t = setup({ behave: (req, n) => { if (n === 1) { req.onDelta('说到一半'); return untilAborted(req.signal); } } });
  t.engine.userMessage(t.room.id, '开始');
  await tick();
  assert.equal(t.engine.snapshot(t.room.id).live.phase, 'replying');
  t.engine.pause(t.room.id);
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.engine.snapshot(t.room.id).run, { paused: true, remaining: 3, total: 3, spoken: [] });
  t.engine.resume(t.room.id);
  await t.engine.idle(t.room.id);
  const ai = t.store.messages(t.room.id).filter((m) => m.authorType === 'ai');
  assert.deepEqual(ai.map((m) => m.status), ['done', 'done', 'done']);
  assert.doesNotMatch(t.calls[1].prompt, /说到一半/);
});

test('a new user message replaces the running discussion', async () => {
  const t = setup({ behave: async () => { await tick(); } });
  t.engine.userMessage(t.room.id, '第一个问题');
  t.engine.userMessage(t.room.id, '@乙 第二个问题');
  await t.engine.idle(t.room.id);
  assert.equal(t.said().at(-1), '乙');
  assert.ok(t.said().length <= 2);
});

test('a failing member is reported and skipped', async () => {
  const t = setup({ behave: (_, n) => { if (n === 1) throw new AdapterError('limited', '额度已用完'); } });
  t.engine.userMessage(t.room.id, '开始');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['乙', '乙']);
  assert.ok(t.store.messages(t.room.id).some((m) => m.authorType === 'system' && m.text.includes('额度已用完')));
});

test('old messages are summarised and not sent again', async () => {
  const t = setup({ mode: 'manual' });
  for (let i = 1; i <= 20; i++) t.engine.userMessage(t.room.id, `旧消息${i}号`);
  t.engine.speak(t.room.id, t.members[0].id);
  await t.engine.idle(t.room.id);
  const [summary, reply] = t.calls;
  assert.equal(summary.model, 'mini');
  assert.match(reply.prompt, /摘要内容/);
  assert.doesNotMatch(reply.prompt, /旧消息1号/);
  assert.equal(reply.prompt.match(/旧消息\d+号/g).length, KEEP_RECENT);
});

test('rooms are independent and deleting one removes its data', async () => {
  const t = setup();
  const other = t.store.createRoom('另一个');
  t.engine.userMessage(t.room.id, '你好');
  await t.engine.idle(t.room.id);
  assert.equal(t.store.messages(other.id).length, 0);
  t.store.deleteRoom(t.room.id);
  assert.equal(t.store.messages(t.room.id).length, 0);
  assert.equal(t.store.members(t.room.id).length, 0);
});

// A stand-in for the Claude Code executable, so tests never use quota.
function fakeClaude(name, body, auth = { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const file = path.join(dir, `${name}.mjs`);
  writeFileSync(file, `
    const out = (e) => console.log(JSON.stringify(e));
    if (process.argv[2] === 'auth') { out(${JSON.stringify(auth)}); } else { ${body} }`);
  return createClaudeCode({ cwd: dir, exe: process.execPath, exeArgs: [file] });
}
const ask = (a, extra) => a.generate({ system: 's', prompt: 'p', model: 'haiku', ...extra });

test('claude: billing variables are removed', () => {
  assert.deepEqual(subscriptionEnv({ ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_USE_BEDROCK: '1', Path: 'p' }), { Path: 'p' });
});

test('claude: streams text and reports usage', async () => {
  const a = fakeClaude('ok', `
    for (const t of ['你', '好']) out({ type: 'stream_event', event: { delta: { type: 'text_delta', text: t } } });
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.5 } } } });
    out({ type: 'result', is_error: false, result: '你好', usage: { input_tokens: 2, cache_read_input_tokens: 5, output_tokens: 3 } });`);
  let streamed = '';
  const r = await ask(a, { onDelta: (t) => { streamed += t; } });
  assert.equal(streamed, '你好');
  assert.deepEqual(r, { text: '你好', tokensIn: 7, tokensOut: 3 });
  assert.equal((await a.status()).usage.fiveHour, 0.5);
});

test('claude: a used-up quota shows as limited and blocks further calls', async () => {
  const a = fakeClaude('limit', `
    out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 600 } });
    out({ type: 'result', is_error: true, result: 'limit' });`);
  await assert.rejects(ask(a), { code: 'limited' });
  assert.equal((await a.status()).state, 'limited');
});

test('claude: refuses API-key billing and non-subscription logins', async () => {
  const key = fakeClaude('key', `out({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY' }); setInterval(() => {}, 1000);`);
  await assert.rejects(ask(key), /API key/);
  const console_ = fakeClaude('console', '', { loggedIn: true, authMethod: 'console' });
  await assert.rejects(ask(console_), { code: 'offline' });
});

test('claude: abort ends the process', async () => {
  const a = fakeClaude('slow', 'setInterval(() => {}, 1000);');
  const c = new AbortController();
  setTimeout(() => c.abort(), 300);
  await assert.rejects(ask(a, { signal: c.signal }), { code: 'aborted' });
});

test('http: full flow, validation and foreign origins', async (t) => {
  const store = new Store(':memory:');
  const sim = createSimulated({ thinkMs: 0, charMs: 0 });
  const { server, engine } = createApp({ store, adapters: new Map([['simulated', sim], ['claude-code', fakeClaude('offline', '', { loggedIn: false })]]) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address();
  const call = (method, url, body, headers = {}) => fetch(`http://127.0.0.1:${port}/api${url}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body),
  });

  const room = await (await call('POST', '/rooms', { name: '房间' })).json();
  assert.equal(room.maxTurns, 3);
  const members = await (await call('GET', `/rooms/${room.id}`)).json();
  assert.deepEqual(members.members.map((m) => m.host), [false, false, true]);
  await call('POST', `/rooms/${room.id}/members`, { name: '模拟评审', adapter: 'simulated' });
  const unnamed = await (await call('POST', '/rooms', { team: 'solo' })).json();
  engine.userMessage(unnamed.id, '@Claude 帮我想个名字\n第二行');
  await engine.idle(unnamed.id);
  assert.equal(store.room(unnamed.id).name, '帮我想个名字');
  store.deleteRoom(unnamed.id);
  await call('POST', `/rooms/${room.id}/messages`, { text: '@模拟评审 你好' });
  await engine.idle(room.id);
  const data = await (await call('GET', `/rooms/${room.id}`)).json();
  assert.deepEqual(data.messages.map((m) => m.authorName), ['用户', '模拟评审']);
  assert.equal(data.messages[1].model, '固定台词');

  assert.equal((await call('PATCH', `/rooms/${room.id}`, { maxTurns: 0 })).status, 400);
  assert.equal((await call('POST', `/rooms/${room.id}/messages`, { text: ' ' })).status, 400);
  assert.equal((await call('GET', '/rooms/999')).status, 404);
  assert.equal((await call('POST', '/rooms', { name: 'x' }, { origin: 'http://evil.example' })).status, 403);
  const rebinding = await new Promise((r) => http.get({ port, host: '127.0.0.1', path: '/api/rooms', headers: { host: 'evil.example' } }, r));
  rebinding.resume();
  assert.equal(rebinding.statusCode, 403);
  assert.equal((await call('DELETE', `/rooms/${room.id}`, {})).status, 200);
  assert.equal(store.rooms().length, 0);
});
