import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { AdapterError } from '../src/adapters/base.js';
import { createClaudeCode, subscriptionEnv } from '../src/adapters/claude-code.js';
import { createGemini, nextReset } from '../src/adapters/gemini.js';
import { createSimulated } from '../src/adapters/simulated.js';
import { chatgptEnv, createCodexCli } from '../src/adapters/codex-cli.js';
import { KEEP_RECENT, plainSummary } from '../src/context.js';
import { Engine, findMentions, titleOf } from '../src/engine.js';
import { readUpload } from '../src/files.js';
import { readLead } from '../src/lead.js';
import { readStance, readTalk } from '../src/talk.js';
import { backUp, inspect, restore } from '../src/backup.js';
import { createApp } from '../src/server.js';
import { diffLines, makeFolder, renameFolder } from '../src/work.js';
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
  const tasks = () => store.messages(room.id).filter((m) => m.authorType === 'ai');
  return { store, engine, room, members, calls, said, tasks };
}
const untilAborted = (signal) => new Promise((_, reject) =>
  signal.addEventListener('abort', () => reject(new AdapterError('aborted', 'x'))));
const give = (...names) => `<plan>\n[ ] 做事（${names.join('、')}）\n</plan>\n正文 ${names.map((n) => `@${n}`).join(' ')}\n<next>${names.join('、')}</next>`;
const tick = () => new Promise((r) => setTimeout(r, 10));

test('mentions: order, longest name, everyone', () => {
  const ms = [{ name: 'Claude' }, { name: 'Claude2' }, { name: '乙' }];
  assert.deepEqual(findMentions('@乙 和 @Claude2 看看', ms).map((m) => m.name), ['乙', 'Claude2']);
  assert.equal(findMentions('@所有人', ms).length, 3);
  assert.equal(findMentions('没有点名', ms).length, 0);
});

test('a lead: plans, hands out work, hears back and closes', async () => {
  const seen = [];
  const replies = [
    '<plan>\n[ ] 写大纲（乙）：三段\n[ ] 算成本（丙）\n</plan>\n@乙 写大纲，@丙 算成本。\n<next>乙、丙</next>',
    '@甲 大纲好了', '@甲 成本 5 元',
    '<plan>\n[ ] 写大纲（乙）：三段\n[x] 算成本（丙）\n</plan>\n@乙 少了第三段，补上。\n<next>乙</next>',
    '@甲 补好了',
    '方案做好了。\n<next>完成</next>'];
  const t = setup({ names: ['甲', '乙', '丙'], behave: (_, n) => replies[n - 1] });
  t.store.updateRoom(t.room.id, { maxTurns: 8 });
  t.engine.emit = (e) => { if (e.type === 'delta') seen.push(e.text); if (e.live) seen.push(e.live.text); };
  t.engine.userMessage(t.room.id, '帮我做一个方案');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙', '丙', '甲', '乙', '甲']);
  assert.match(t.calls[1].prompt, /甲 在带头做这件事，刚才在群里给你派了活/);
  assert.match(t.calls[3].prompt, /\[ \] 写大纲（乙）：三段/); // the plan goes along
  assert.doesNotMatch(t.calls[2].prompt, /大纲好了/); // same round: they do not see each other
  assert.match(t.calls[3].prompt, /大纲好了[^]*成本 5 元/);
  assert.match(t.calls[4].prompt, /少了第三段/);
  assert.deepEqual(t.tasks().map((m) => m.kind), ['', '', '', '', '', 'conclusion']);
  assert.deepEqual(t.tasks().map((m) => m.plan?.steps.map((s) => s.done) ?? null), [[false, false], null, null, null, null, [true, true]]);
  assert.doesNotMatch(seen.join(''), /plan>|next>/);
  assert.equal(t.engine.snapshot(t.room.id).run, null);
});

test('a discussion: everyone takes part, they choose who goes on, and it ends when they agree', async () => {
  const seen = [];
  const lines = ['我觉得可以。\n<next>讨论</next>', '不行，太贵。<next>甲</next>', '贵在哪？<next>丙</next>', '房租。<next>乙</next>', '<next>谈拢了</next>', '先不做，太贵。<next>完成</next>'];
  const t = setup({ names: ['甲', '乙', '丙'], behave: (_, n) => lines[n - 1] });
  t.engine.emit = (e) => { if (e.type === 'delta') seen.push(e.text); if (e.live) seen.push(e.live.text); };
  t.engine.userMessage(t.room.id, '我想开店');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙', '甲', '丙', '甲']);
  assert.match(t.calls[1].prompt, /我觉得可以[^]*现在你（乙）接话[^]*还没说过话的：丙[^]*第 2 次发言，最多 8 次/);
  assert.match(t.calls[2].prompt, /太贵[^]*正在讨论，又轮到你[^]*没说过话（丙）/);
  assert.match(t.calls[3].prompt, /太贵[^]*贵在哪/); // they see all that was said
  assert.deepEqual(t.tasks().map((m) => m.kind), ['', '', '', '', 'conclusion']);
  assert.equal(t.tasks()[4].plan, null);
  assert.doesNotMatch(seen.join(''), /</);
  assert.equal(t.engine.snapshot(t.room.id).run, null);
  t.engine.discuss(t.room.id);
  await t.engine.idle(t.room.id);
  assert.match(t.calls[6].prompt, /再讨论一轮/);
  assert.deepEqual(['说<', '说<nex', '说<next>甲', 'a<b'].map((x) => readTalk(x).text), ['说', '说', '说', 'a<b']);
});

test('they know each other\'s model, the user, and show where they stand', async () => {
  const lines = ['开头<next>讨论</next>', '太贵\n<stance>反对：甲</stance>\n<next>甲</next>', '你说得对\n<stance>改主意：乙</stance>\n<next>讨论</next>', '<next>谈拢了</next>', '先不做\n理由：贵\n<stance>同意：路人</stance><next>完成</next>'];
  const seen = [];
  const t = setup({ behave: (_, n) => lines[n - 1] });
  Object.assign(t.engine.adapters.get('fake'), { company: '某公司', models: [{ id: 'x', label: '型号X（贵）', about: '擅长算账' }] });
  t.engine.emit = (e) => { if (e.type === 'delta') seen.push(e.text); if (e.live) seen.push(e.live.text); if (e.live?.to) seen.push(`to ${e.live.to}`); };
  t.store.setSetting('about', '每周只有 10 小时');
  t.engine.userMessage(t.room.id, '开店吗');
  await t.engine.idle(t.room.id);
  assert.match(t.calls[0].system, /你现在用的型号是 型号X。[^]*- 乙：某公司 的 型号X，擅长算账。除了聊天和检查，还能：没有别的[^]*每周只有 10 小时/);
  assert.deepEqual(t.tasks().map((m) => m.stance), [null, { kind: '反对', to: '甲' }, { kind: '改主意', to: '乙' }, null]);
  assert.doesNotMatch(seen.join('') + t.tasks().map((m) => m.text).join(''), /stance|</);
  assert.ok(seen.includes('to 甲'));
  assert.deepEqual(['a<st', 'a\n<stance>反', 'a<b'].map((x) => readStance(x).raw), ['a', 'a', 'a<b']);
});

test('a discussion: nobody ends it before all were heard, and the limit does', async () => {
  const run = async (behave, { maxTurns = 8, names = ['甲', '乙', '丙'] } = {}) => {
    const t = setup({ names, behave });
    t.store.updateRoom(t.room.id, { maxTurns });
    t.engine.userMessage(t.room.id, '聊聊');
    await t.engine.idle(t.room.id);
    return t;
  };
  const hasty = await run((_, n) => (n === 1 ? '开头<next>讨论</next>' : '同意<next>谈拢了</next>'));
  assert.deepEqual(hasty.said(), ['甲', '乙', '丙', '甲', '乙', '甲']); // to agree with the first words does not count
  assert.doesNotMatch(hasty.calls[3].prompt, /<next>完成/);
  assert.match(hasty.calls[5].prompt, /<next>完成/);
  const alone = await run((_, n) => ['开头<next>乙</next>', '你说呢<next>甲</next>', '定了<next>完成</next>', '等等<next>甲</next>', '好<next>完成</next>'][n - 1]);
  assert.deepEqual(alone.said(), ['甲', '乙', '甲', '丙', '甲']); // 丙 was not heard yet
  assert.deepEqual(alone.tasks().map((m) => m.kind), ['', '', '', '', 'conclusion']);
  const endless = await run((req) => (/讨论到这里为止|现在由你收尾/.test(req.prompt) ? '到此<next>完成</next>' : '还有<next>谁都行</next>').replace('谁都行', /开头和收尾/.test(req.prompt) ? '讨论' : '谁都行'));
  assert.equal(endless.calls.length, 7); // the next would be the last, and that belongs to 甲
  assert.deepEqual([endless.said().at(-1), endless.tasks().at(-1).kind], ['甲', 'conclusion']);
  const three = await run(() => '话<next>讨论</next>', { maxTurns: 3 });
  assert.deepEqual(three.said(), ['甲', '乙', '甲']);
  const silent = await run((_, n) => ['开头<next>讨论</next>', '不对<next>谁都行</next>', '<next>谈拢了</next>', '好<next>讨论</next>', '<next>谈拢了</next>', '好<next>完成</next>'][n - 1]);
  assert.deepEqual([silent.said(), silent.calls.length], [['甲', '乙', '甲', '甲'], 6]); // 丙 had nothing to add
  const broken = await run((_, n) => { if (n === 2) throw new AdapterError('failed', '坏了'); return n === 1 ? '开头<next>讨论</next>' : '同意<next>谈拢了</next>'; });
  assert.deepEqual(broken.said(), ['甲', '丙', '甲', '丙', '甲']); // the others go on
  const left = await run((_, n) => { if (n === 2) throw new AdapterError('failed', '坏了'); return n === 1 ? '开头<next>讨论</next>' : '只有我了'; }, { names: ['甲', '乙'] });
  assert.deepEqual([left.said(), left.tasks().at(-1).kind], [['甲', '甲'], 'conclusion']);
  const t0 = setup({ behave: (_, n) => { if (n === 2) t0.engine.userMessage(t0.room.id, '插一句'); return n > 2 ? '好' : '话<next>讨论</next>'; } });
  t0.engine.userMessage(t0.room.id, '开始');
  await tick();
  await t0.engine.idle(t0.room.id);
  assert.equal(t0.calls.length, 3);
  assert.match(t0.calls[2].prompt, /插一句/);
});

test('something to be made: first they agree how, then the lead hands out the work', async () => {
  const lines = ['我打算这样做<next>讨论后动手</next>', '换个办法<next>甲</next>', '<plan>\n[ ] 写（乙）\n</plan>\n你说得对。@乙 你来写\n<next>乙</next>', '@甲 写好了', '做好了<next>完成</next>'];
  const t = setup({ behave: (_, n) => lines[n - 1] });
  t.engine.userMessage(t.room.id, '帮我写一个方案');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙', '甲', '乙', '甲']);
  assert.match(t.calls[1].prompt, /先把做法谈定/);
  assert.match(t.calls[2].prompt, /变成计划，马上分工/);
  assert.match(t.calls[3].prompt, /刚才在群里给你派了活/);
  assert.equal(t.tasks().at(-1).kind, 'conclusion');
  const long = setup({ behave: () => '再说<next>讨论后动手</next>' });
  long.engine.userMessage(long.room.id, '帮我写一个方案');
  await long.engine.idle(long.room.id);
  assert.equal(long.calls.length, 3); // half of the turns are kept for the work
  assert.match(long.calls[2].prompt, /讨论到这里为止/);
});

test('a simple request costs one turn', async () => {
  for (const reply of ['直接回答', '直接回答\n<next>完成</next>', '<plan>坏的</plan>正文', '你要哪种？<next>用户</next>', '正文<next>路人</next>']) {
    const t = setup({ behave: () => reply });
    t.engine.userMessage(t.room.id, '你好');
    await t.engine.idle(t.room.id);
    assert.equal(t.calls.length, 1);
    assert.equal(t.tasks()[0].kind, '');
    assert.doesNotMatch(t.tasks()[0].text, /plan|next/);
  }
});

test('a lead: the user names it, it keeps open work, and it can hand over, but not for ever', async () => {
  const t = setup({ names: ['甲', '乙', '丙'], behave: (_, n) => (n === 1 ? '你要哪种？<next>用户</next>' : undefined) });
  const say = async (text) => { t.engine.userMessage(t.room.id, text); await t.engine.idle(t.room.id); };
  await say('@乙 带头做个方案');
  await say('第二种'); // the answer goes to the one who asked
  assert.deepEqual(t.said(), ['乙', '乙']);
  assert.match(t.calls[0].prompt, /由你（乙）开头和收尾/);

  const h = setup({ names: ['甲', '乙'], behave: (req) => `你更合适<next>换人带头：${/你（甲）开/.test(req.prompt) ? '乙' : '甲'}</next>` });
  h.store.updateRoom(h.room.id, { maxTurns: 10 });
  h.engine.userMessage(h.room.id, '做个方案');
  await h.engine.idle(h.room.id);
  assert.match(h.calls[1].prompt, /甲 刚把带头交给你/);
  const leads = h.calls.filter((c) => /开头和收尾/.test(c.prompt)).map((c) => c.prompt.match(/你（(.)）开/)[1]);
  assert.deepEqual([...new Set(leads.slice(2))], ['甲']); // after two times it stays where it is
  assert.ok(h.calls.length <= 10);
  assert.ok(h.calls.slice(2).every((c) => !/换人带头：名字/.test(c.prompt)));
});

test('a lead: always gets the last word within the limit, and can go on later', async () => {
  const t = setup({ names: ['甲', '乙', '丙'], behave: (req) => (/现在由你收尾/.test(req.prompt) ? '做到一半<next>没做完</next>' : /开头和收尾/.test(req.prompt) ? give('乙') : undefined) });
  t.store.updateRoom(t.room.id, { maxTurns: 3 });
  t.engine.userMessage(t.room.id, '@丙 做个方案');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['丙', '乙', '丙']);
  assert.match(t.store.messages(t.room.id).at(-1).text, /3 次发言的上限.*接着做/);
  t.engine.goOn(t.room.id);
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said().slice(3), ['丙', '乙', '丙']);
  assert.match(t.calls[3].prompt, /计划：\n\[ \] 做事/);
  const twice = readLead('<plan>\n[ ] a\n</plan>\n<plan>\n[x] a\n</plan>\n改好了<next>乙</next>');
  assert.deepEqual([twice.text, twice.plan, twice.names], ['改好了', [{ text: 'a', done: true }], ['乙']]);
  assert.deepEqual(['<pl', '<plan>\n[ ] a', '<plan>[ ] a</plan>说<ne', 'a<b'].map((x) => readLead(x).text), ['', '', '说', 'a<b']);
});

test('everyone: each available member speaks once', async () => {
  const t = setup({ names: ['甲', '乙', '丙'], mode: 'manual' });
  t.engine.adapters.set('off', { id: 'off', models: [], status: async () => ({ state: 'limited' }) });
  t.store.db.prepare("UPDATE members SET adapter = 'off' WHERE id = ?").run(t.members[1].id);
  t.engine.userMessage(t.room.id, '@所有人 怎么看');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '丙']);
  assert.match(t.calls[1].prompt, /每位成员的看法/);
  t.engine.everyone(t.room.id);
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '丙', '甲', '丙']);
  assert.ok(t.store.messages(t.room.id).every((m) => m.authorType !== 'system'));
});

test('a check goes to someone other than the last author', async () => {
  const t = setup({ mode: 'manual' });
  t.engine.userMessage(t.room.id, '问题');
  await t.engine.idle(t.room.id);
  t.engine.check(t.room.id);
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙']);
  assert.equal(t.tasks()[1].kind, 'conclusion');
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

test('databases from the first version are upgraded', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'boardroom-')), 'old.db');
  const old = new Store(file);
  const room = old.createRoom('旧');
  old.addMember(room.id, { name: '甲', adapter: 'fake' });
  old.db.exec("UPDATE rooms SET mode = 'free', max_turns = 3, talk_turns = 9; PRAGMA user_version = 0");
  old.db.exec('ALTER TABLE rooms DROP COLUMN auto_name; ALTER TABLE members DROP COLUMN persona; ALTER TABLE messages DROP COLUMN kind; ALTER TABLE messages DROP COLUMN plan');
  old.close();
  const store = new Store(file);
  assert.equal(store.members(room.id)[0].name, '甲');
  assert.deepEqual([store.room(room.id).mode, store.room(room.id).maxTurns], ['auto', 9]);
  assert.equal(store.addMessage(room.id, { authorType: 'user', authorName: '用户', text: 'x' }).kind, '');
  store.close();
});

test('pause stops the reply, resume takes the turn again', async () => {
  const t = setup({ behave: (req, n) => {
    if (n === 1) return give('乙');
    if (n === 2) { req.onDelta('说到一半'); return untilAborted(req.signal); }
  } });
  t.engine.userMessage(t.room.id, '开始');
  await tick();
  assert.equal(t.engine.snapshot(t.room.id).live.phase, 'replying');
  t.engine.pause(t.room.id);
  await t.engine.idle(t.room.id);
  const { run } = t.engine.snapshot(t.room.id);
  assert.deepEqual([run.paused, run.index, run.steps.length], [true, 1, 3]);
  t.engine.resume(t.room.id);
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.tasks().map((m) => [m.authorName, m.status]), [['甲', 'done'], ['乙', 'done'], ['甲', 'done']]);
  assert.doesNotMatch(t.calls[2].prompt, /说到一半/);
});

test('a new user message replaces the running discussion', async () => {
  const t = setup({ behave: async () => { await tick(); } });
  t.engine.userMessage(t.room.id, '第一个问题');
  t.engine.userMessage(t.room.id, '@乙 第二个问题');
  await t.engine.idle(t.room.id);
  assert.equal(t.said().at(-1), '乙');
  assert.ok(t.said().length <= 2);
});

test('someone else takes over from a member that fails', async () => {
  const t = setup({ behave: (_, n) => { if (n === 1) throw new AdapterError('limited', '额度已用完'); } });
  t.engine.userMessage(t.room.id, '开始');
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.said(), ['乙']);
  assert.ok(t.store.messages(t.room.id).some((m) => m.authorType === 'system' && m.text.includes('额度已用完')));
});

test('if every member fails, the task waits and can go on', async () => {
  const t = setup({ behave: () => { throw new AdapterError('failed', '坏了'); } });
  t.engine.userMessage(t.room.id, '开始');
  await t.engine.idle(t.room.id);
  assert.equal(t.calls.length, 2);
  assert.equal(t.engine.snapshot(t.room.id).run.paused, true);
  t.engine.resume(t.room.id);
  await t.engine.idle(t.room.id);
  assert.equal(t.calls.length, 4);
});

test('unfinished work survives a restart', async () => {
  const t = setup({ behave: (req, n) => (n === 1 ? give('乙') : n === 2 ? untilAborted(req.signal) : undefined) });
  t.engine.userMessage(t.room.id, '开始');
  await tick();
  const events = [];
  const again = new Engine({ store: t.store, adapters: t.engine.adapters, emit: (e) => events.push(e) }); // as after a crash
  again.restore();
  assert.match(t.store.messages(t.room.id).at(-1).text, /中途关闭/);
  assert.deepEqual([again.snapshot(t.room.id).run.paused, again.snapshot(t.room.id).run.index], [true, 1]);
  again.resume(t.room.id);
  await again.idle(t.room.id);
  assert.deepEqual(t.said(), ['甲', '乙', '甲']);
  assert.equal(t.store.unfinishedRuns().length, 0);
});

test('a plain summary keeps what the user asked for', () => {
  const m = (authorType, text) => ({ authorType, authorName: authorType === 'user' ? '用户' : '甲', text });
  let s = plainSummary('', [m('user', '预算最多 5000 元')]);
  for (let i = 0; i < 200; i++) s = plainSummary(s, [m('user', `问题${i}`.padEnd(60, '。')), m('ai', 'x'.repeat(200))]);
  assert.match(s, /5000/);
  assert.ok(s.length < 6000);
});

test('files go only to the members that need them', async () => {
  const t = setup({ names: ['甲', '乙', '丙'], mode: 'manual' });
  const a = t.store.addFile(t.room.id, { name: '表.csv', mime: 'text/plain', text: '机密数字' });
  const b = t.store.addFile(t.room.id, { name: '图.png', mime: 'image/png', data: Buffer.from('x') });
  t.engine.userMessage(t.room.id, '看看', [a.id, b.id]);
  await t.engine.idle(t.room.id);
  assert.match(t.calls[0].prompt, /机密数字/);
  assert.equal(t.calls[0].files.length, 1);
  t.engine.userMessage(t.room.id, '今天天气如何');
  await t.engine.idle(t.room.id);
  assert.doesNotMatch(t.calls.at(-1).prompt, /机密数字/);
  assert.match(t.calls.at(-1).prompt, /没有发给你：表.csv、图.png/);
  t.engine.userMessage(t.room.id, '表里第一行是什么');
  await t.engine.idle(t.room.id);
  assert.match(t.calls.at(-1).prompt, /机密数字/);
});

test('uploads: text encodings, Word files and refusals', () => {
  assert.equal(readUpload('C:\\x\\a.txt', Buffer.from('你好')).text, '你好');
  assert.equal(readUpload('a.txt', Buffer.from([0xc4, 0xe3, 0xba, 0xc3])).text, '你好'); // GBK
  const xml = Buffer.from('<w:p><w:r><w:t>甲 &amp; 乙</w:t></w:r></w:p><w:p><w:t>第二段</w:t></w:p>');
  const name = Buffer.from('word/document.xml');
  const body = deflateRawSync(xml);
  const local = Buffer.alloc(30); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt16LE(8, 10); central.writeUInt32LE(body.length, 20); central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(30 + name.length + body.length, 16);
  assert.equal(readUpload('a.docx', Buffer.concat([local, name, body, central, name, end])).text, '甲 & 乙\n第二段');
  for (const [n, data] of [['a.xlsx', 'x'], ['a.exe', 'MZ\0\0'], ['a.pdf', 'not'], ['a.docx', 'broken file, not a zip'], ['a.txt', '']]) {
    assert.throws(() => readUpload(n, Buffer.from(data)), { name: 'Error' }, n);
  }
});

test('old messages are summarised and not sent again', async () => {
  const t = setup({ mode: 'manual' });
  for (let i = 1; i <= 20; i++) t.store.addMessage(t.room.id, { authorType: 'user', authorName: '用户', text: `旧消息${i}号` });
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
  assert.equal(subscriptionEnv({ ANTHROPIC_API_KEY: 'x', BOARDROOM_ALLOW_API_KEY: '1' }).ANTHROPIC_API_KEY, 'x'); // only if the user chose it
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

test('claude: looks things up only when allowed, and shows where', async () => {
  const a = fakeClaude('web', `
    const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
    out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    out({ type: 'stream_event', event: { delta: { type: 'text_delta', text: '我查一下' } } });
    if (arg('--tools')) {
      out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'WebSearch' } } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Links: [{"title":"网站","url":"https://a.example/x"}]' }] } });
      out({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
      out({ type: 'stream_event', event: { delta: { type: 'text_delta', text: arg('--tools') } } });
    }
    out({ type: 'result', is_error: false, result: 'x' });`);
  let searches = 0;
  const r = await ask(a, { web: true, onSearch: () => { searches++; } });
  assert.deepEqual([r.text, r.sources, searches], ['我查一下\n\nWebSearch,WebFetch', '[网站](https://a.example/x)', 1]);
  assert.equal((await ask(a)).sources, undefined);
  assert.match((await ask(a, { web: true, prompt: '问\n附件「a」的内容' })).text, /WebSearch$/);
});

test('work: files in the folder, permission by click, undo', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const at = (n) => path.join(dir, 'work', n);
  const answers = [];
  const t = setup({ names: ['甲'], mode: 'manual', behave: async (req, n) => {
    if (n === 1) { writeFileSync(at('a.txt'), '一\n二\n'); return '写好了'; }
    if (n === 2) { writeFileSync(at('a.txt'), '一\n三\n'); return '改好了'; }
    if (n === 3) { writeFileSync(at('b.txt'), 'x'); answers.push(await t.engine.permission(req.work.hook, { tool_name: 'PowerShell', tool_input: { command: 'dir' } })); return '好'; }
    if (n === 4) { writeFileSync(at('c.txt'), 'x'); return untilAborted(req.signal); }
  } });
  t.engine.adapters.get('fake').work = true;
  Object.assign(t.engine, { copies: path.join(dir, 'undo'), hookUrl: (token) => token });
  const say = async (text) => { t.engine.userMessage(t.room.id, text); await t.engine.idle(t.room.id); return t.store.messages(t.room.id).at(-1); };
  assert.equal((await say('先聊')).changes, null); // off by default
  assert.equal(t.calls[0].work, false);
  t.calls.length = 0;
  const { mkdirSync } = await import('node:fs');
  mkdirSync(at(''), { recursive: true });
  t.store.updateRoom(t.room.id, { work: true, workDir: at('') });
  const first = await say('写');
  assert.deepEqual(first.changes.files.map((f) => [f.path, f.kind, f.added, f.removed]), [['a.txt', 'new', 2, 0]]);
  const second = await say('改');
  assert.deepEqual(second.changes.files.map((f) => [f.kind, f.added, f.removed]), [['changed', 1, 1]]);
  assert.throws(() => t.engine.undo(first), /后来又改过/);
  t.engine.undo(second);
  assert.equal(readFileSync(at('a.txt'), 'utf8'), '一\n二\n');
  t.engine.undo(t.store.message(first.id));
  assert.equal(existsSync(at('a.txt')), false);

  const third = say('跑命令');
  await tick();
  const { ask } = t.engine.snapshot(t.room.id).live;
  assert.equal(ask.detail, 'dir');
  t.engine.answer(t.room.id, 'wrong', true);
  assert.deepEqual(answers, []);
  t.engine.answer(t.room.id, ask.id, true);
  await third;
  assert.deepEqual(answers, [true]);
  assert.equal(await t.engine.permission(t.calls[2].work.hook, {}), false); // the turn is over

  t.engine.userMessage(t.room.id, '停');
  await tick();
  const late = t.engine.permission(t.calls[3].work.hook, { tool_name: 'Bash', tool_input: {} });
  t.engine.pause(t.room.id);
  assert.equal(await late, false);
  await t.engine.idle(t.room.id);
  assert.deepEqual(t.store.messages(t.room.id).at(-1).changes.files.map((f) => f.path), ['c.txt']);
  assert.deepEqual(diffLines('a\nb\nc', 'a\nc\nd'), [[' ', 'a'], ['-', 'b'], [' ', 'c'], ['+', 'd']]);
});

/** 甲 and 乙 can write files, 丙 (another company) can only look. */
function workRoom({ limit = 6, behave }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const write = (text) => writeFileSync(path.join(dir, 'a.txt'), text);
  const t = setup({ names: ['甲', '乙', '丙'], behave: (req, n) => behave(n, write, req) });
  const fake = t.engine.adapters.get('fake');
  fake.work = true;
  t.engine.adapters.set('other', { ...fake, work: false });
  t.store.db.prepare("UPDATE members SET adapter = 'other' WHERE id = ?").run(t.members[2].id);
  Object.assign(t.engine, { copies: mkdtempSync(path.join(tmpdir(), 'boardroom-')), hookUrl: (x) => x });
  t.store.updateRoom(t.room.id, { work: true, workDir: dir, maxTurns: limit });
  const go = async (action = () => t.engine.userMessage(t.room.id, '做一个文件')) => { action(); await t.engine.idle(t.room.id); };
  return { ...t, go, last: () => t.store.messages(t.room.id).at(-1) };
}

test('a lead: what it made itself is checked by the other company before it is done', async () => {
  const t = workRoom({ behave: (n, write) => {
    if (n === 1) { write('错的'); return '写好了<next>完成</next>'; }
    if (n === 2) return '@甲 第一行错了';
    if (n === 3) { write('对的'); return '改好了'; }
    if (n === 4) return '@甲 通过';
    return '可以用了。打开 a.txt';
  } });
  await t.go();
  assert.deepEqual(t.said(), ['甲', '丙', '甲', '丙', '甲']);
  assert.deepEqual(t.tasks().map((m) => m.kind), ['', '', '', '', 'conclusion']);
  assert.match(t.calls[0].system, /- 甲：.*还能：写文件\n[^]*- 丙：.*还能：没有别的/); // what each can do comes from the connection
  assert.match(t.calls[1].prompt, /「a.txt」的内容[^]*错的[^]*独立检查[^]*你不能改文件/);
  assert.match(t.calls[2].prompt, /第一行错了/);
  assert.equal(t.engine.snapshot(t.room.id).run, null);
  const talk = workRoom({ behave: () => '只是聊天' });
  await talk.go();
  assert.equal(talk.calls.length, 1); // nothing was made, nothing to check
  const short = workRoom({ limit: 2, behave: (n, write) => (write('x'), '做了') });
  await short.go();
  assert.equal(short.calls.length, 1);
  assert.match(short.last().text, /没有人检查过/);
});

test('a check asked for by the user: sent back until it passes, or to the limit', async () => {
  const good = workRoom({ behave: (n, write) => (n === 1 ? (write('错的'), '写好了') : ['第一行错了\n<result>要改</result>', (write('对的'), '改好了'), '可以用了\n<result>通过</result>'][n - 2]), limit: 1 });
  await good.go();
  good.store.updateRoom(good.room.id, { maxTurns: 6 });
  await good.go(() => good.engine.check(good.room.id));
  assert.deepEqual(good.said(), ['甲', '丙', '甲', '丙']);
  assert.equal(good.tasks().at(-1).kind, 'conclusion');
  assert.match(good.calls[2].prompt, /第一行错了[^]*逐条改好/);
  assert.doesNotMatch(good.tasks().map((m) => m.text).join(), /result/);
  const bad = workRoom({ limit: 3, behave: (n, write, req) => (/独立检查/.test(req.prompt) ? '不行<result>要改</result>' : (write(String(n)), '做了')) });
  await bad.go(() => { bad.engine.speak(bad.room.id, bad.store.members(bad.room.id)[0].id); });
  await bad.go(() => bad.engine.check(bad.room.id));
  assert.equal(bad.calls.length, 4);
  assert.match(bad.last().text, /3 次发言的上限/);
});

test('members keep the order the user gives them, and the top one answers first', async () => {
  const t = setup({ names: ['甲', '乙', '丙'], behave: () => '好' });
  const [a, b, c] = t.members.map((m) => m.id);
  t.store.orderMembers([c, a, b]);
  assert.deepEqual(t.store.members(t.room.id).map((m) => m.name), ['丙', '甲', '乙']);
  t.store.addMember(t.room.id, { name: '丁', adapter: 'fake' });
  assert.deepEqual(t.store.members(t.room.id).map((m) => m.name), ['丙', '甲', '乙', '丁']);
  t.engine.userMessage(t.room.id, '你好');
  await t.engine.idle(t.room.id);
  assert.equal(t.said()[0], '丙');
});

test('a member can be removed or replaced at any time, also while speaking', async () => {
  const setupRun = () => {
    let started; const speaking = new Promise((r) => { started = r; });
    const t = setup({ names: ['甲', '乙', '丙'], behave: (req, n) => (n === 1 ? (req.onDelta('说到一半'), started(), new Promise((_, no) => req.signal.addEventListener('abort', () => no(new AdapterError('aborted', 'x'))))) : '接手了') });
    return { ...t, speaking };
  };
  const others = (t) => t.store.members(t.room.id).map((m) => m.name);

  const gone = setupRun();
  gone.engine.userMessage(gone.room.id, '做事');
  await gone.speaking;
  gone.store.deleteMember(gone.members[0].id);
  gone.engine.leave(gone.room.id, gone.members[0].id);
  await gone.engine.idle(gone.room.id);
  assert.deepEqual(others(gone), ['乙', '丙']);
  assert.deepEqual(gone.tasks().map((m) => [m.authorName, m.text, m.status]), [['甲', '说到一半', 'interrupted'], ['乙', '接手了', 'done']]);
  assert.equal(gone.engine.snapshot(gone.room.id).run, null);

  const swapped = setupRun();
  swapped.engine.userMessage(swapped.room.id, '做事');
  await swapped.speaking;
  const added = swapped.store.replaceMember(swapped.members[0].id, { name: '丁', adapter: 'fake' });
  swapped.engine.leave(swapped.room.id, swapped.members[0].id, added.id);
  await swapped.engine.idle(swapped.room.id);
  assert.deepEqual(others(swapped), ['丁', '乙', '丙']); // in the same place
  assert.deepEqual(swapped.said(), ['甲', '丁']);
  assert.equal(new Set(swapped.store.members(swapped.room.id).map((m) => m.color)).size, 3);
  assert.equal(swapped.store.member(swapped.members[1].id).color, 1); // the others keep theirs
});

test('backups: one a day, the oldest go, and one can be restored', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const where = { dataDir: path.join(base, 'data'), backupDir: path.join(base, 'backup') };
  mkdirSync(where.dataDir);
  const open = () => new Store(path.join(where.dataDir, 'boardroom.db'));
  let store = open();
  const room = store.createRoom('重要');
  store.addMessage(room.id, { authorType: 'user', authorName: '用户', text: '别丢' });
  for (let day = 1; day <= 16; day++) await backUp(store.db, where.backupDir, new Date(2026, 0, day, 9));
  const file = await backUp(store.db, where.backupDir, new Date(2026, 0, 16, 10));
  const names = readdirSync(where.backupDir).sort();
  assert.equal(names.length, 14);
  assert.equal(names[0], '聊天记录-2026-01-03.db');
  assert.deepEqual(inspect(file), { rooms: 1, messages: 1 });
  store.deleteRoom(room.id);
  store.createRoom('后来的');
  store.close();

  const kept = await restore(file, where);
  store = open();
  assert.deepEqual(store.rooms().map((r) => r.name), ['重要']);
  assert.equal(store.messages(room.id)[0].text, '别丢');
  store.close();
  assert.equal(inspect(kept).rooms, 1); // what was there before is not lost either

  writeFileSync(file, 'broken');
  await assert.rejects(restore(file, where));
  store = open();
  assert.equal(store.rooms().length, 1); // a bad backup changes nothing
  store.close();
});

test('a room and its unused work folder are named after the first request', async () => {
  assert.equal(titleOf('帮我做：一个记账网页，双击就能用。\n要能：导出'), '一个记账网页');
  assert.equal(titleOf('@Claude-A 你好'), '你好');
  const base = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const old = makeFolder(base, { id: 7, name: '新聊天室' });
  const other = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  writeFileSync(path.join(makeFolder(other, { id: 8, name: 'x' }), 'a.txt'), 'a');
  assert.equal(path.basename(makeFolder(other, { id: 8, name: 'x' })), '8 x (2)'); // not into the files of a deleted room
  const now = renameFolder(old, { id: 7, name: '一个记账网页' });
  assert.deepEqual(readdirSync(base), ['7 一个记账网页']);
  writeFileSync(path.join(now, 'a.txt'), 'x');
  assert.equal(renameFolder(now, { id: 7, name: '别的' }), now); // in use: stays
  assert.deepEqual(readdirSync(base), ['7 一个记账网页']);
});

test('claude: working is confined by its own permission rules', async () => {
  const a = fakeClaude('work', `out({ type: 'result', is_error: false, result: JSON.stringify([process.cwd(), process.argv.slice(3)]) });`);
  const dir = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const [cwd, args] = JSON.parse((await ask(a, { web: true, work: { dir, hook: 'http://127.0.0.1:1/x' } })).text);
  assert.equal(path.basename(cwd), path.basename(dir));
  const { permissions, hooks } = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.deepEqual(permissions.allow, ['Edit(./**)', 'WebSearch']);
  assert.deepEqual(permissions.ask, ['PowerShell', 'Bash', 'WebFetch']);
  assert.equal(hooks.PermissionRequest[0].hooks[0].url, 'http://127.0.0.1:1/x');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'default');
  assert.ok(!args.some((x) => /dangerously|bypass|acceptEdits/.test(x)));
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
  process.env.BOARDROOM_ALLOW_API_KEY = '1';
  try { assert.equal((await console_.status(true)).state, 'online'); } finally { delete process.env.BOARDROOM_ALLOW_API_KEY; }
});

test('claude: files are sent as content blocks', async () => {
  const a = fakeClaude('files', `
    let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => {
      const c = JSON.parse(s).message.content;
      out({ type: 'result', is_error: false, result: c.map((x) => x.type).join() + process.argv.includes('--input-format') }); });`);
  const r = await ask(a, { files: [{ name: 'a.pdf', mime: 'application/pdf', data: Buffer.from('x') }, { name: 'b.png', mime: 'image/png', data: Buffer.from('x') }] });
  assert.equal(r.text, 'document,image,texttrue');
});

// A stand-in for `codex app-server`.
function fakeCodex(name, { account = { type: 'chatgpt', planType: 'plus' }, used = 10, turn = '', patience, limits = '' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'boardroom-'));
  const file = path.join(dir, `${name}.mjs`);
  writeFileSync(file, `
    import { createInterface } from 'node:readline';
    const out = (m) => console.log(JSON.stringify(m));
    const window = (m, p) => ({ windowDurationMins: m, usedPercent: p, resetsAt: Math.floor(Date.now() / 1000) + 600 });
    createInterface({ input: process.stdin }).on('line', (l) => {
      const { id, method, params } = JSON.parse(l);
      const ok = (result) => out({ id, result });
      if (method === 'initialize') ok({});
      if (method === 'account/read') ok({ account: ${JSON.stringify(account)} });
      if (method === 'account/rateLimits/read') ${limits} ok({ ordinaryUsageAllowed: ${used < 100}, rateLimits: { primary: window(300, 0), secondary: window(10080, ${used}) } });
      if (method === 'model/list') ok({ data: [{ id: 'g', displayName: 'G' }] });
      if (method === 'thread/start') ok({ thread: { id: params.approvalPolicy + params.sandbox } });
      if (method === 'turn/start') { ok({}); ${turn} }
    });`);
  return createCodexCli({ cwd: dir, exe: process.execPath, exeArgs: [file], patience });
}

test('codex: a slow or failed status does not hold up the others', async () => {
  const a = fakeCodex('late', { patience: 1, limits: "if (process.env.X) ;", turn: '' });
  assert.equal((await a.status()).soon, true);
  assert.equal((await a.status(true)).state, 'online');
  assert.equal((await a.status()).state, 'online');
  const bad = fakeCodex('bad', { limits: "return out({ id, error: { message: 'workspace routing discovery timed out' } });" });
  assert.match((await bad.status()).detail, /暂时连不上/);
});

test('codex: streams text from a ChatGPT plan', async () => {
  const a = fakeCodex('ok', { turn: `
    for (const delta of ['你', '好']) out({ method: 'item/agentMessage/delta', params: { delta } });
    out({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { total: { inputTokens: 7, outputTokens: 3 } } } });
    out({ method: 'item/completed', params: { item: { type: 'agentMessage', text: '你好' } } });
    out({ method: 'turn/completed', params: { turn: { status: 'completed' } } });` });
  assert.equal((await a.status()).state, 'online');
  assert.deepEqual(a.models.map((m) => m.id), ['default', 'g']);
  let streamed = '';
  assert.deepEqual(await ask(a, { onDelta: (t) => { streamed += t; } }), { text: '你好', tokensIn: 7, tokensOut: 3 });
  assert.equal(streamed, '你好');
});

test('codex: used-up quota, API keys and pause', async () => {
  const full = fakeCodex('full', { used: 100 });
  const st = await full.status();
  assert.equal(st.state, 'limited');
  assert.ok(st.resetsAt > Date.now());
  await assert.rejects(ask(full), { code: 'limited' });
  assert.equal((await fakeCodex('key', { account: { type: 'apiKey' } }).status()).state, 'offline');
  assert.deepEqual(chatgptEnv({ OPENAI_API_KEY: 'x', Path: 'p' }), { Path: 'p' });
  const c = new AbortController();
  const slow = fakeCodex('slow');
  await slow.status();
  setTimeout(() => c.abort(), 300);
  await assert.rejects(ask(slow, { signal: c.signal }), { code: 'aborted' });
});

test('gemini: key check, streaming, limits and pause', async (t) => {
  let reply;
  let sent;
  const sse = (...events) => events.map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`).join('') + 'event: done\ndata: [DONE]\n\n';
  const google = http.createServer(async (req, res) => {
    const ok = req.headers['x-goog-api-key'] === 'good';
    if (!ok) { res.writeHead(401); return res.end('{"error":{"code":"authentication","message":"x"}}'); }
    if (req.url === '/models') return res.end('{}');
    let body = '';
    for await (const c of req) body += c;
    sent = JSON.parse(body);
    reply(res);
  });
  await new Promise((r) => google.listen(0, '127.0.0.1', r));
  t.after(() => { google.close(); google.closeAllConnections(); });
  const keyFile = path.join(mkdtempSync(path.join(tmpdir(), 'boardroom-')), 'key.txt');
  const make = () => createGemini({ keyFile, switchMs: 1000, base: `http://127.0.0.1:${google.address().port}` });
  const a = make();
  assert.equal((await a.status()).needsKey, true);
  await assert.rejects(a.setKey('bad'), /不接受/);
  assert.equal((await make().status()).needsKey, true); // a bad key is not stored
  await a.setKey('good');
  assert.equal((await make().status()).state, 'online');

  reply = (res) => res.end(sse({ event_type: 'step.delta', delta: { type: 'thought_summary', content: {} } },
    { event_type: 'step.delta', delta: { type: 'text', text: '你' } }, { event_type: 'step.delta', delta: { type: 'text', text: '好' } },
    { event_type: 'interaction.completed', interaction: { usage: { total_input_tokens: 5, total_output_tokens: 2, total_thought_tokens: 1 } } }));
  let streamed = '';
  const r = await a.generate({ system: 's', prompt: 'p', model: 'gemini-helium', files: [{ name: 'a.pdf', mime: 'application/pdf', data: Buffer.from('x') }], onDelta: (d) => { streamed += d; } });
  assert.deepEqual([r, streamed], [{ text: '你好', tokensIn: 5, tokensOut: 3, model: 'Gemini Helium' }, '你好']);
  assert.deepEqual([sent.store, sent.input.map((i) => i.type)], [false, ['document', 'text']]);

  const answer = reply;
  const tried = [];
  reply = (res) => { tried.push(sent.model); if (tried.length < 2) { res.writeHead(503); return res.end('{"error":{"code":"service_unavailable"}}'); } answer(res); };
  assert.equal((await ask(a, { model: 'gemini-helium' })).model, 'Gemini 3.5 Flash Lite');
  assert.equal((await ask(a, { model: 'gemini-helium' })).model, 'Gemini 3.5 Flash Lite'); // helium is left alone for a while
  assert.deepEqual(tried, ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  reply = (res) => { res.writeHead(503); res.end('{}'); };
  await assert.rejects(ask(a), /太忙/);
  assert.equal((await a.status()).state, 'online');

  reply = (res) => { if (sent.model === 'gemini-helium') res.write('event: x\n\n'); else answer(res); };
  assert.equal((await ask(createGemini({ keyFile, switchMs: 300, base: `http://127.0.0.1:${google.address().port}` }), { model: 'gemini-helium' })).model, 'Gemini 3.5 Flash Lite'); // too slow
  reply = (res) => res.write('event: x\n\n');
  const c = new AbortController();
  setTimeout(() => c.abort(), 100);
  await assert.rejects(ask(a, { signal: c.signal }), { code: 'aborted' });
  const full = (res) => { res.writeHead(429); res.end('{"error":{"code":"quota_exceeded","message":"x"}}'); };
  reply = (res) => { if (sent.model === 'gemini-helium') full(res); else answer(res); };
  assert.notEqual((await ask(make(), { model: 'gemini-helium' })).model, 'Gemini Helium'); // each model has its own limit
  reply = full;
  await assert.rejects(ask(a), { code: 'limited' });
  assert.equal((await a.status()).state, 'limited');
  let cuts = 0;
  reply = (res) => { if (cuts++ < 4) res.destroy(); else answer(res); };
  assert.equal((await ask(createGemini({ keyFile, switchMs: 300, base: `http://127.0.0.1:${google.address().port}` }), { model: 'gemini-helium' })).text, '你好'); // the line failed once
  assert.equal(nextReset(new Date('2026-12-23T07:30:00Z')), Date.parse('2026-12-23T08:00:00Z'));
});

test('claude: an unreachable service is reported soon', async () => {
  const a = fakeClaude('offline', "for (let i = 1; i <= 6; i++) out({ type: 'system', subtype: 'api_retry', attempt: i, error_status: null }); setInterval(() => {}, 1000);");
  let retries = 0;
  await assert.rejects(ask(a, { onRetry: () => { retries++; } }), /连不上 Claude/);
  assert.equal(retries, 6);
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
  assert.equal(room.maxTurns, 8);
  const members = await (await call('GET', `/rooms/${room.id}`)).json();
  assert.deepEqual(members.members.map((m) => m.name), ['Claude']); // no Codex here
  assert.equal(room.mode, 'auto');
  await call('POST', `/rooms/${room.id}/members`, { name: '模拟评审', adapter: 'simulated' });
  const unnamed = await (await call('POST', '/rooms', {})).json();
  engine.userMessage(unnamed.id, '@Claude 帮我想个名字\n第二行');
  await engine.idle(unnamed.id);
  assert.equal(store.room(unnamed.id).name, '帮我想个名字');
  store.deleteRoom(unnamed.id);
  await call('POST', `/rooms/${room.id}/messages`, { text: '@模拟评审 你好' });
  await engine.idle(room.id);
  const data = await (await call('GET', `/rooms/${room.id}`)).json();
  assert.deepEqual(data.messages.map((m) => m.authorName), ['用户', '模拟评审']);
  assert.equal(data.messages[1].model, '固定台词');

  await call('POST', '/about', { text: '我是老师' });
  assert.equal((await (await call('GET', '/about')).json()).text, '我是老师');
  assert.equal((await call('POST', '/about', { text: 'x'.repeat(801) })).status, 400);
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'boardroom-')), 'work');
  mkdirSync(path.join(dir, '子'), { recursive: true });
  writeFileSync(path.join(dir, '子', '页 1.html'), '<h1>好</h1>');
  writeFileSync(path.join(dir, 'a.bat'), 'x');
  writeFileSync(path.join(dir, '..', 'secret.txt'), 'x');
  store.updateRoom(room.id, { workDir: dir });
  const made = (p) => fetch(`http://127.0.0.1:${port}/made/${room.id}/${p}`);
  const page = await made(encodeURIComponent('子') + '/' + encodeURIComponent('页 1.html'));
  assert.equal(await page.text(), '<h1>好</h1>');
  assert.match(page.headers.get('content-security-policy'), /^sandbox allow-scripts; default-src 'none'/);
  assert.deepEqual([(await made('..%2Fsecret.txt')).status, (await made('a.bat')).status, (await made('%ZZ')).status], [404, 404, 400]);
  assert.equal((await call('POST', `/rooms/${room.id}/open-file`, { path: 'a.bat' })).status, 400);
  assert.equal((await call('POST', `/rooms/${room.id}/open-file`, { path: '..\\secret.txt' })).status, 404);

  const upload = (name, body, type = 'application/octet-stream') => fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}/files?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': type }, body });
  const file = await (await upload('笔记.txt', '内容')).json();
  assert.equal(file.name, '笔记.txt');
  assert.equal((await upload('a.xlsx', 'x')).status, 400);
  assert.equal((await upload('a.txt', 'x', 'text/plain')).status, 415);
  assert.equal((await upload('a.txt', 'x'.repeat(10_000_001))).status, 413);
  await call('POST', `/rooms/${room.id}/messages`, { text: '@模拟评审 看文件', fileIds: [file.id] });
  await engine.idle(room.id);
  assert.equal(store.messages(room.id).findLast((m) => m.authorType === 'user').files[0].name, '笔记.txt');
  assert.equal((await call('DELETE', `/files/${file.id}`, {})).status, 404); // already sent

  assert.equal((await call('PATCH', `/rooms/${room.id}`, { maxTurns: 0 })).status, 400);
  assert.equal((await call('PATCH', `/rooms/${room.id}`, { work: true })).status, 400); // no folder set up here
  assert.equal((await (await call('POST', '/permission/guess', { tool_name: 'Bash' })).json()).hookSpecificOutput.decision.behavior, 'deny');
  assert.deepEqual(await (await call('PATCH', `/rooms/${room.id}`, { mode: 'manual', maxTurns: 6, web: false })).json().then((r) => [r.mode, r.maxTurns, r.web]), ['manual', 6, false]);
  assert.equal((await call('POST', `/rooms/${room.id}/messages`, { text: ' ' })).status, 400);
  assert.equal((await call('GET', '/rooms/999')).status, 404);
  assert.equal((await call('POST', '/rooms', { name: 'x' }, { origin: 'http://evil.example' })).status, 403);
  const rebinding = await new Promise((r) => http.get({ port, host: '127.0.0.1', path: '/api/rooms', headers: { host: 'evil.example' } }, r));
  rebinding.resume();
  assert.equal(rebinding.statusCode, 403);
  assert.equal((await call('DELETE', `/rooms/${room.id}`, {})).status, 200);
  assert.equal(store.rooms().length, 0);
});
