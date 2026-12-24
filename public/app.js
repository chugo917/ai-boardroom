import { COLORS, face, partOf } from './faces.js';
import { markdown } from './markdown.js';
import { listen, voiceIsLocal, voiceSupported } from './voice.js';

const $ = (id) => document.getElementById(id);
const S = {
  rooms: [], adapters: [],
  room: null, members: [], messages: [], run: null, live: null, more: false,
  busy: new Map(), // roomId -> who is speaking there
  unread: new Set(),
};
const PAGE = 100;
const TEMPLATES = [
  ['做一个东西', '一位带头派活，检查好再交付', '帮我做：\n做到这样算完成：', true],
  ['评审方案', '找漏洞，给出改好的版本', '帮我评审下面这个方案：先找出最大的漏洞和风险，再给出改好的版本。\n\n方案：'],
  ['做决定', '比较选项，给出明确建议', '帮我做一个决定，比较各个选项，最后给出明确的建议和理由。\n\n我要决定的是：\n我的选项：\n我最在意的是：'],
  ['写文档', '分工写初稿，检查后交付', '帮我写一份可以直接用的文档。\n\n文档是：\n给谁看：\n必须包含：'],
  ['检查文件', '找出错误、矛盾和遗漏', '检查我上传的文件，找出错误、前后矛盾和遗漏的地方，并写出应该怎么改。'],
  ['拆解计划', '把目标变成能执行的步骤', '把下面的目标拆成能执行的计划，写清楚步骤、先后顺序、时间和风险。\n\n目标：\n期限和条件：'],
];

// ---- Helpers ----

async function api(method, url, body) {
  const res = await fetch(`/api${url}`, method === 'GET' ? {} : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
const roomApi = (action, body) => api('POST', `/rooms/${S.room.id}/${action}`, body);

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}
const attempt = (fn) => async (...args) => {
  try { return await fn(...args); } catch (e) {
    console.error(e);
    toast(e instanceof TypeError ? '连接不上 AI Boardroom，请确认程序还在运行' : e.message);
  }
};

function el(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter((c) => c != null && c !== false));
  return n;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const byAge = (members) => [...members].sort((a, b) => a.id - b.id);
const colorOf = (name) => {
  const m = S.members.find((x) => x.name === name);
  return m ? COLORS[m.color % COLORS.length] : '#7d8394'; // grey: no longer in the room
};
const avatar = (name, { size = 38, state } = {}) => face({ color: colorOf(name), part: partOf(S.members.find((m) => m.name === name)), size, state });
/** Up to three small faces that stand for a room. */
const group = (members) => el('span', { className: 'group' }, ...byAge(members).slice(0, 3).map((m) =>
  face({ color: COLORS[m.color % COLORS.length], part: partOf(m), size: members.length > 1 ? 24 : 38 })));

const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
function dayName(ms) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86400000);
  return days === 0 ? '今天' : days === 1 ? '昨天' : new Date(ms).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
}
/** A moment in the future, such as "今天 20:15" or "12月27日 08:52". */
const when = (ms) => `${new Date(ms).toDateString() === new Date().toDateString() ? '今天' : new Date(ms).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} ${clock(ms)} `;
const geminiNeedsKey = () => !!S.adapters.find((a) => a.id === 'gemini')?.status.needsKey;
const adapterOf = (m) => S.adapters.find((a) => a.id === m?.adapter);
const modelOf = (m) => adapterOf(m)?.models.find((x) => x.id === m.model)?.label.replace(/（.*/, '') ?? '';
const memberById = (id) => S.members.find((m) => m.id === id);
const names = () => [...S.members.map((m) => m.name), '所有人'];
const VERB = { thinking: '正在思考', searching: '正在上网查', working: '正在动手做', replying: '正在回复', summarizing: '正在整理前文', retrying: '连接不顺，正在重试' };
const phase = () => S.live?.phase;
/** How a speaker stands to the one it answers: the face it makes, and the words. */
const MOOD = { 反对: 'against', 同意: 'agree', 补充: 'adds', 改主意: 'changed' };
const stanceText = ({ kind, to }) => ({ 反对: `不同意 ${to}`, 同意: `同意 ${to}`, 补充: `补充 ${to}`, 改主意: `被 ${to} 说服，改主意了` })[kind];
const moodOf = (m) => MOOD[m?.stance?.kind] ?? '';
/** The model that really answered last, because a busy one is replaced. */
const lastModel = (m) => S.messages.findLast((x) => x.memberId === m.id && x.authorType === 'ai' && x.model)?.model;

// ---- Rooms ----

function renderRooms() {
  $('room-list').replaceChildren(...S.rooms.map((r) => {
    const busy = S.busy.get(r.id);
    const b = el('button', { onclick: attempt(() => openRoom(r.id)) },
      group(r.members),
      el('strong', { textContent: r.name }),
      el('time', { textContent: dayName(r.updatedAt) === '今天' ? clock(r.updatedAt) : dayName(r.updatedAt) }),
      el('span', { className: `preview${busy ? ' busy' : ''}`, textContent: busy ? `${busy} 正在发言…` : r.preview || '还没有消息' }),
      S.unread.has(r.id) && el('span', { className: 'unread', title: '有新消息' }));
    b.setAttribute('aria-current', r.id === S.room?.id);
    return el('li', {}, b);
  }));
}

// ---- Messages ----

function copyButton(text) {
  const b = el('button', { title: '复制', onclick: attempt(async () => {
    await navigator.clipboard.writeText(text);
    b.replaceChildren(icon('check'));
    setTimeout(() => b.replaceChildren(icon('copy')), 1500);
  }) }, icon('copy'));
  b.setAttribute('aria-label', '复制');
  return b;
}

const sameGroup = (a, b) => a && a.authorType === b.authorType && a.authorName === b.authorName
  && !a.kind && !b.kind && b.createdAt - a.createdAt < 5 * 60_000 && dayName(a.createdAt) === dayName(b.createdAt);

const unfolded = new Set(); // what the user opened, or watched arrive, in this room
/** Adds a button that shows the whole of a long text, or folds it again. */
function foldable(box, id) {
  const b = el('button', { type: 'button', className: 'unfold' });
  const show = () => {
    const open = unfolded.has(id);
    box.classList.toggle('folded', !open);
    b.textContent = open ? '收起' : '展开全文';
    b.setAttribute('aria-expanded', open);
  };
  b.onclick = () => { if (!unfolded.delete(id)) unfolded.add(id); show(); };
  box.append(b);
  show();
}
const isLong = (text) => text.length > 260 || text.split('\n').length > 9;
/** One line in place of the messages that led to a result. */
function processNode(id, steps) {
  const key = `process ${id}`;
  const open = unfolded.has(key);
  const spoke = steps.filter((m) => m.authorType === 'ai');
  const files = new Set(steps.flatMap((m) => (m.changes && !m.changes.undone ? m.changes.files.map((f) => f.path) : [])));
  const b = el('button', { type: 'button', onclick: () => { if (!unfolded.delete(key)) unfolded.add(key); renderMessages(); $('messages').querySelector(`[data-process="${id}"]`).focus(); } },
    el('span', { textContent: `${[...new Set(spoke.map((m) => m.authorName))].join('、')} 的讨论过程，${spoke.length} 条${files.size ? `，改动了 ${files.size} 个文件` : ''}` }), el('span', { className: 'toggle', textContent: open ? '收起' : '展开' }));
  b.dataset.process = id;
  b.setAttribute('aria-expanded', open);
  const turned = [...new Set(spoke.filter((m) => m.stance?.kind === '改主意').map((m) => m.authorName))];
  if (turned.length) b.firstChild.append(`，${turned.join('、')}改过主意`);
  return el('li', { className: 'process' }, b);
}
/** The parts a conclusion can have, each on a line of its own that starts with its name. */
const PARTS = { 理由: 'why', 同意: 'agree', 还在争: 'against', 还差什么: 'why', 要你决定: 'ask', 下一步: 'why' };
const PART = /^\s*(?:[-*]\s*)?(?:\*\*)?(理由|同意|还在争|还差什么|要你决定|下一步)(?:\*\*)?\s*[：:]\s*(?:\*\*)?\s*(.*)$/;
/** A conclusion: the headline, then what they agree on, what not, and what the user has to decide. */
function verdict(m) {
  const [head, ...rest] = m.text.trim().split(/\n+/);
  const headline = head.replace(/^#+\s*/, '').replace(/\*\*|`/g, '').replace(/^结论[：:]\s*/, '');
  const free = [];
  const parts = [];
  for (const line of m.text.trim().slice(head.length).split('\n')) {
    const p = line.match(PART);
    if (p) parts.push([p[1], p[2]]);
    else if (parts.length) parts.at(-1)[1] += `\n${line}`;
    else free.push(line);
  }
  const body = free.join('\n').trim();
  const card = el('div', { className: 'verdict' }, el('p', { textContent: m.plan ? `${m.authorName}汇报结果` : `${m.authorName}总结的结论` }), el('div', { className: 'headline', textContent: headline }),
    body && el('div', { className: 'bubble' }, markdown(body, names())),
    parts.length > 0 && el('dl', {}, ...parts.filter(([, text]) => text.trim()).map(([name, text]) => el('div', { className: PARTS[name] }, el('dt', { textContent: name }), el('dd', { className: 'bubble' }, markdown(text.trim(), names()))))));
  const made = resultsOf(m);
  if (made.length) card.append(madeNode(made, m === S.result));
  if (S.room.work && (made.length || m.plan)) card.append(el('button', { type: 'button', className: 'open-result', textContent: '打开工作文件夹', onclick: attempt(() => roomApi('open-folder')) }));
  if (rest.join('').length > 900) foldable(card, m.id); // a result is there to be read; only fold what fills the screen
  return card;
}

// ---- What was made, to see and open here ----

const latestResult = () => S.messages.findLast((m) => m.kind === 'conclusion' && resultsOf(m).length);
/** The files that were made on the way to this conclusion and are still there, a page first. */
function resultsOf(m) {
  const end = S.messages.indexOf(m);
  let from = end;
  while (from > 0 && S.messages[from - 1].authorType !== 'user') from -= 1;
  const files = new Map();
  for (const x of S.messages.slice(from, end + 1)) if (x.changes && !x.changes.undone) for (const f of x.changes.files) files.set(f.path, f);
  const rank = (f) => { const i = [/\.html?$/i, /\.(png|jpe?g|gif|webp|svg)$/i, /\.(md|txt|csv|docx|xlsx|pptx|pdf)$/i].findIndex((r) => r.test(f.path)); return i < 0 ? 9 : i; };
  return [...files.values()].filter((f) => f.after).sort((a, b) => rank(a) - rank(b));
}
const madeUrl = (path, version = '') => `/made/${S.room.id}/${path.split(/[\\/]/).map(encodeURIComponent).join('/')}?${version}`;
const canShow = (path) => /\.(html?|svg|png|jpe?g|gif|webp|md|txt|csv)$/i.test(path);
const canOpen = (path) => /\.(html?|svg|png|jpe?g|gif|webp|pdf|txt|md|csv|json|docx|xlsx|pptx|mp3|wav|mp4)$/i.test(path);
/** The file itself. A page runs in a frame that can reach neither this app nor the network. */
function preview(f) {
  const url = madeUrl(f.path, f.after?.slice(0, 12));
  if (/\.html?$/i.test(f.path)) {
    const frame = el('iframe', { src: url, title: f.path, loading: 'lazy', referrerPolicy: 'no-referrer' });
    frame.setAttribute('sandbox', 'allow-scripts');
    return frame;
  }
  if (!/\.(md|txt|csv)$/i.test(f.path)) return el('img', { src: url, alt: f.path });
  const box = el('div', { className: 'bubble text' });
  fetch(url).then((r) => (r.ok ? r.text() : Promise.reject(new Error('这个文件已经不在了')))).then((t) => { box.replaceChildren(/\.md$/i.test(f.path) ? markdown(t.slice(0, 20000), names()) : el('pre', { textContent: t.slice(0, 20000) })); }).catch((e) => { box.textContent = e.message; });
  return box;
}
const openFile = (path) => attempt(() => roomApi('open-file', { path }));
function showFile(f) {
  $('show-title').textContent = f.path;
  $('show').replaceChildren(preview(f));
  $('show-open').textContent = /\.html?$/i.test(f.path) ? '在浏览器里打开' : '用电脑上的程序打开';
  $('show-open').onclick = openFile(f.path);
  $('show-dialog').showModal();
}
function madeNode(files, withPreview) {
  const main = withPreview && files.find((f) => canShow(f.path));
  return el('div', { className: 'made' },
    main && el('div', { className: 'peek' }, preview(main), el('button', { type: 'button', title: `放大看 ${main.path}`, ariaLabel: `放大看 ${main.path}`, onclick: () => showFile(main) })),
    el('ul', {}, ...files.slice(0, 6).map((f) => el('li', {}, icon('file'), el('span', { textContent: f.path, title: f.path }),
      canShow(f.path) && el('button', { type: 'button', className: 'link', textContent: '查看', onclick: () => showFile(f) }),
      canOpen(f.path) && el('button', { type: 'button', className: 'link', textContent: '打开', onclick: openFile(f.path) }))),
      files.length > 6 && el('li', {}, el('small', { textContent: `还有 ${files.length - 6} 个，在工作文件夹里` }))));
}

const kb = (n) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);
const fileChip = (f, ...more) => el('li', { className: 'file' }, icon('file'), el('span', { textContent: f.name, title: f.name }), el('small', { textContent: f.size ? kb(f.size) : '正在上传' }), ...more);
const checkLabel = (s) => (s.check && !/检查|核对|审/.test(s.do) ? `检查：${s.do}` : s.do);
/** The lead's plan, above the message that made it or closed it. */
const stepList = (steps) => el('ol', { className: 'steps' }, ...steps.map((s) => el('li', { className: s.done ? 'done' : '' }, el('i', { textContent: s.done ? '✓' : '' }), el('span', { textContent: s.text }))));
const planNode = (plan) => (plan.steps ? el('div', { className: 'plan' }, el('p', { textContent: `计划，做好 ${plan.steps.filter((s) => s.done).length}/${plan.steps.length} 步` }), stepList(plan.steps)) : oldPlan(plan));
/** Chats from before there was a lead have the work split in advance. */
const oldPlan = (plan) => el('div', { className: 'plan' }, plan[0].done && el('p', { textContent: `做到这样算完成：${plan[0].done}` }), el('p', { textContent: '分工' }),
  el('ol', {}, ...plan.map((s) => el('li', {}, avatar(s.name, { size: 24 }), el('b', { textContent: s.name }), el('span', { textContent: checkLabel(s) })))));

const KIND = { new: '新建', changed: '修改', deleted: '删除' };
const FILES_SHOWN = 12;
/** The files a turn changed, with a way to look at and undo them. */
function changesNode(m) {
  const { files, undone } = m.changes;
  const count = (f) => (f.added == null ? '' : `+${f.added} −${f.removed}`);
  return el('div', { className: `changes${undone ? ' undone' : ''}` },
    el('header', {}, undone ? '这些改动已经撤销' : `改动了 ${files.length} 个文件`,
      !undone && el('button', { className: 'link', textContent: '撤销', onclick: attempt(async () => {
        if (await confirmed('撤销这次改动？', '这些文件会回到改动之前的样子，新建的文件会删除。', '撤销')) await api('POST', `/messages/${m.id}/undo`);
      }) })),
    el('ul', {}, ...files.slice(0, FILES_SHOWN).map((f) => el('li', {}, el('button', { textContent: f.path, title: '看改动', onclick: attempt(() => showDiff(m, f)) }), el('small', { textContent: `${KIND[f.kind]} ${count(f)}` }))),
      files.length > FILES_SHOWN && el('li', {}, el('small', { textContent: `还有 ${files.length - FILES_SHOWN} 个文件` }))));
}
async function showDiff(m, f) {
  const { lines } = await api('GET', `/messages/${m.id}/diff?path=${encodeURIComponent(f.path)}`);
  $('diff-title').textContent = `${KIND[f.kind]}：${f.path}`;
  $('diff').replaceChildren(...(lines ? lines.map(([k, text]) => el('div', { className: { '+': 'add', '-': 'del', '…': 'gap' }[k] ?? '', textContent: k === '…' ? '…' : `${k} ${text}` })) : [el('div', { textContent: '这不是文字文件，不能显示内容。' })]));
  $('diff-dialog').showModal();
}

function messageNode(m, previous, fold = false) {
  if (m.authorType === 'system') {
    const who = m.kind === 'error' && memberById(m.memberId);
    return el('li', { className: 'note' }, el('span', {}, m.text, m.changes && changesNode(m),
      who && el('button', { className: 'link', textContent: '重试', onclick: attempt(() => api('POST', `/members/${who.id}/speak`)) })));
  }
  const user = m.authorType === 'user';
  const first = !sameGroup(previous, m) || !!m.stance;
  const name = el('b', { textContent: m.authorName });
  const li = el('li', { className: [m.authorType, first && 'first', m.status, m.kind].filter(Boolean).join(' ') },
    !user && avatar(m.authorName, { state: moodOf(m) }),
    el('div', { className: 'content' },
      !user && first && el('div', { className: 'who' }, name, m.model, m.stance && el('span', { className: `stance ${moodOf(m)}`, textContent: stanceText(m.stance) })),
      m.plan && planNode(m.plan),
      !!m.files?.length && el('ul', { className: 'files' }, ...m.files.map((f) => fileChip(f))),
      m.kind === 'conclusion' && m.status === 'done' ? verdict(m) : el('div', { className: 'bubble' }, markdown(m.text, names())),
      m.changes && changesNode(m),
      el('div', { className: 'stamp' }, m.status === 'sending' ? '正在发送' : clock(m.createdAt), m.status === 'interrupted' && '已中断',
        !user && copyButton(m.text))));
  if (m.id && m.id === S.arrived) li.classList.add('arrived');
  if (!user) li.style.setProperty('--seat', colorOf(m.authorName));
  if (fold) foldable(li.querySelector('.bubble'), m.id);
  if (m.tokensIn) li.querySelector('.stamp').title = `输入 ${m.tokensIn}，输出 ${m.tokensOut} tokens`;
  return li;
}

const scroller = $('scroller');
const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
/** Runs `change` and stays at the newest message if the reader was there. */
function following(change, force = false) {
  const stick = force || atBottom();
  change();
  if (stick) toBottom();
  $('jump').hidden = atBottom();
}
let stuck = true;
scroller.addEventListener('scroll', () => { stuck = atBottom(); $('jump').hidden = stuck; });
// The bars below the chat change height; keep the newest message in view.
new ResizeObserver(() => { if (stuck) toBottom(); }).observe(scroller);
$('jump').onclick = toBottom;

function renderMessages() {
  $('older').hidden = !S.more;
  const nodes = [];
  // What led to a result is one line; the result itself is there to be read.
  // The latest discussion stays open: seeing them talk is the point.
  const led = new Map();
  S.result = latestResult();
  const latest = S.messages.findLast((m) => m.kind === 'conclusion');
  S.messages.forEach((m, i) => {
    if (m.kind !== 'conclusion' || m.status !== 'done') return;
    let from = i;
    while (from > 0 && S.messages[from - 1].authorType !== 'user' && S.messages[from - 1].kind !== 'conclusion') from -= 1;
    const steps = S.messages.slice(from, i);
    // Of the latest one only the work is folded, not what they said before it.
    const work = steps.findIndex((x) => x.plan || x.changes);
    const folded = m !== latest ? steps : work < 0 ? [] : steps.slice(work + (steps[work].stance ? 1 : 0)); // its answer to the others stays too
    if (folded.some((x) => x.authorType === 'ai')) for (const x of folded) led.set(x, { id: m.id, steps: folded });
  });
  const newest = S.messages.findLast((m) => m.authorType === 'ai');
  S.messages.forEach((m, i) => {
    const previous = S.messages[i - 1];
    if (!previous || dayName(previous.createdAt) !== dayName(m.createdAt)) nodes.push(el('li', { className: 'day', textContent: dayName(m.createdAt) }));
    const part = led.get(m);
    if (part?.steps[0] === m) nodes.push(processNode(part.id, part.steps));
    if (part && !unfolded.has(`process ${part.id}`)) return;
    nodes.push(messageNode(m, previous, m !== newest && m.status === 'done' && m.kind !== 'conclusion' && isLong(m.text)));
  });
  $('messages').replaceChildren(...nodes);
  S.arrived = null;
  renderEmpty();
  renderLive();
}

function renderEmpty() {
  const empty = !S.messages.length && !S.live;
  $('empty').hidden = !empty;
  if (!empty) return;
  const active = S.members.filter((m) => m.enabled);
  $('empty').replaceChildren(
    el('h3', { textContent: active.length > 1 ? '说一句话，他们就开始讨论' : active.length ? `和 ${active[0].name} 聊聊` : '先在右侧添加一位 AI 成员' }),
    el('div', { className: 'cast' }, ...active.map((m) => el('div', {}, avatar(m.name, { size: 64 }),
      el('b', { textContent: m.name }), el('p', { textContent: memberState(m).state === 'limited' ? '额度受限' : adapterOf(m)?.company ?? '' })))),
    el('details', { className: 'templates' }, el('summary', { textContent: '用模板开头' }), el('div', { className: 'ideas' }, ...TEMPLATES.map(([name, what, text, work]) => el('button', { onclick: attempt(async () => { if (!work || S.room.work || await allowWork()) useTemplate(text); }) }, el('b', { textContent: name }), el('span', { textContent: what }))))));
}

/** Fills the input box; the cursor goes to the first blank to complete. */
function useTemplate(text) {
  endVoice();
  input.value = text;
  const blank = text.indexOf('：\n', text.indexOf('\n\n') + 1);
  const at = blank > 0 ? blank + 1 : text.length;
  input.focus();
  input.setSelectionRange(at, at);
  composed();
  if (text.includes('上传的文件') && !attached().length) $('file').click();
}

let liveFrame = 0;
function renderLive() {
  cancelAnimationFrame(liveFrame);
  liveFrame = 0;
  let node = $('live');
  if (!S.live) return node?.remove();
  if (node?.dataset.member !== String(S.live.memberId)) {
    node?.remove();
    node = messageNode({ authorType: 'ai', authorName: S.live.name, memberId: S.live.memberId, model: modelOf(memberById(S.live.memberId)), text: '', createdAt: Date.now() });
    node.id = 'live';
    node.dataset.member = S.live.memberId;
    node.querySelector('.stamp').remove();
    $('messages').append(node);
    renderEmpty();
  }
  if (S.live.to && !node.querySelector('.stance')) node.querySelector('.who').append(el('span', { className: 'stance adds', textContent: `在回 ${S.live.to}` }));
  const bubble = node.querySelector('.bubble');
  node.querySelector('.face').className = `face ${phase()}`;
  if (S.live.text) return bubble.replaceChildren(markdown(S.live.text, names()));
  if (!bubble.querySelector('.dots')) bubble.replaceChildren(el('span', { className: 'thinking-text' }, el('span', { className: 'dots' }, el('i'), el('i'), el('i')), el('span', { className: 'elapsed' })));
  const seconds = Math.floor((Date.now() - S.live.since) / 1000);
  bubble.querySelector('.elapsed').textContent = `${S.live.to && phase() === 'thinking' ? `在想怎么回 ${S.live.to}` : VERB[phase()]}${seconds > 2 ? ` ${seconds} 秒` : ''}`;
}
setInterval(() => { if (S.live && !S.live.text) renderLive(); }, 1000);

// ---- Header, progress and next steps ----

function renderHeader() {
  $('room-name').textContent = S.room.name;
  document.title = `${S.live?.ask ? '要你点头 ' : S.live ? '● ' : ''}${S.room.name} · AI Boardroom`;
  const active = S.members.filter((m) => m.enabled).map((m) => m.name);
  $('room-sub').textContent = S.live ? `${S.live.name} ${VERB[phase()]}…` : active.join('、') || '还没有 AI 成员';
}

function step(member, state, title = '') {
  return el('span', { className: `seat ${state}`, title },
    member ? avatar(member.name, { size: 34, state: state === 'now' ? phase() : '' }) : el('span', { className: 'blank' }),
    el('span', { textContent: state === 'done' && member ? `${member.name} ✓` : member?.name ?? '待定' }));
}

/** Everybody who takes part, as they are now. Those who listen look at the one who speaks. */
function stage() {
  const from = S.messages.findLastIndex((m) => m.authorType === 'user');
  const said = S.messages.slice(from + 1);
  const there = S.members.filter((m) => m.enabled && adapterOf(m)?.status.state === 'online');
  const speaks = there.findIndex((m) => m.id === S.live?.memberId);
  return el('div', { className: 'stage' }, ...there.map((m, i) => {
    const now = i === speaks;
    const mood = moodOf(said.findLast((x) => x.memberId === m.id));
    return el('span', { className: now ? 'now' : '', title: m.name }, avatar(m.name, { size: 36, state: now ? phase() : `${mood} ${speaks < 0 ? '' : i < speaks ? 'look-right' : 'look-left'}` }));
  }));
}

function renderTrack() {
  const { run, live, members } = S;
  const act = (label, action, className = '') => el('button', { type: 'button', textContent: label, className, onclick: attempt(() => roomApi(action)) });
  const parts = [];
  const ask = live?.ask;
  if (ask) {
    const say = (label, allow, className) => el('button', { type: 'button', textContent: label, className, onclick: attempt(() => roomApi('answer', { id: ask.id, allow })) });
    $('track').className = 'asking';
    $('track').hidden = false;
    $('track').replaceChildren(el('div', { className: 'ask' }, el('b', { textContent: `${live.name} ${ask.title}` }), el('pre', { textContent: ask.detail }), ask.note && el('p', { className: 'muted', textContent: `它的说明：${ask.note}` })), say('允许这一次', true, 'primary'), say('不允许', false, ''), act('暂停', 'pause'));
    return;
  }
  const running = run && (run.steps.length > 1 || run.planning || run.paused || live);
  if (running) {
    const now = run.steps[run.index];
    if (run.lead && !run.paused) parts.push(stage());
    if (run.steps.length > 1 && !run.lead) parts.push(el('div', { className: 'seats' }, ...run.steps.map((s, i) =>
      step(memberById(s.memberId), i < run.index ? 'done' : i === run.index && live ? 'now' : 'next', s.do))));
    parts.push(el('div', { className: 'progress grow' },
      el('b', { textContent: run.paused ? '已暂停' : live && run.planning && phase() === 'thinking' ? `${live.name}正在想怎么做` : live?.to && phase() === 'thinking' ? `${live.name}在想怎么回 ${live.to}` : live ? `${live.name}${VERB[phase()]}${live.phase === 'working' && live.doing ? `：${live.doing}` : ''}` : '准备下一位' }),
      run.talk ? el('span', { className: 'muted', textContent: `大家在讨论，第 ${run.index + 1} 次发言，最多 ${run.limit} 次，谈拢就停。你可以随时插话` })
        : run.lead ? el('span', { className: 'muted', textContent: run.steps.length > 1 ? `第 ${run.index + 1} 次发言，最多 ${run.limit} 次。你可以随时插话` : '小问题直接回答，其他的叫大家一起讨论' })
        : run.steps.length > 1 ? el('span', { className: 'muted', textContent: `第 ${run.index + 1} 步，共 ${run.steps.length} 步${now?.do ? `：${checkLabel(now)}` : ''}` }) : null));
    if (run.lead && run.plan && !run.paused) parts.at(-1).append(el('details', { className: 'plan-now', open: S.planOpen !== false, ontoggle: (e) => { S.planOpen = e.target.open; } }, el('summary', { textContent: `计划，做好 ${run.plan.filter((s) => s.done).length}/${run.plan.length} 步` }), stepList(run.plan)));
    if (run.paused) parts.push(act('继续', 'resume', 'primary'), act('结束', 'stop'));
    else parts.push(act('暂停', 'pause'));
  } else if (!run) {
    const last = S.messages.findLast((m) => m.authorType !== 'system');
    const active = members.filter((m) => m.enabled && adapterOf(m)?.status.state === 'online');
    const other = active.find((m) => m.id !== last?.memberId);
    const open = S.messages.at(-1);
    if (last && active.length > 1 && open.authorType === 'system' && open.text.includes('接着做')) parts.push(act('接着做', 'goOn', 'primary'));
    else if (last && active.length > 1) {
      if (last.authorType === 'ai' && (S.room.work || S.room.mode !== 'auto')) parts.push(act(last.kind === 'conclusion' ? '换个人再检查' : S.room.work && S.messages.at(-1).text.includes('接着改') ? '接着改' : `让${other.name}检查`, 'check'));
      if (S.room.mode !== 'auto') parts.push(act('大家都说', 'everyone'));
      parts.push(act(last.kind === 'conclusion' ? '再讨论一轮' : '让大家讨论', 'discuss'));
    }
  }
  $('track').className = running ? 'running' : '';
  $('track').replaceChildren(...parts);
  $('track').hidden = !parts.length;
}

// ---- Side panel ----

function memberState(m) {
  if (S.live?.memberId === m.id) return { state: phase(), label: VERB[phase()] };
  if (!m.enabled) return { state: 'offline', label: '不参加' };
  const st = adapterOf(m)?.status ?? { state: 'offline', detail: '正在检查状态…' };
  if (st.state === 'limited') return { state: 'limited', label: `额度受限，${when(st.resetsAt)}恢复` };
  if (st.state === 'online') return { state: 'online', label: '在线' };
  return { state: 'offline', label: st.detail || '离线' };
}

function renderMembers() {
  if (S.dragging) return; // drawn again when the drag ends
  $('member-list').replaceChildren(...S.members.map((m) => {
    const st = memberState(m);
    const li = el('li', { className: m.enabled ? '' : 'off', onpointerdown: (e) => dragMember(e, li) },
      el('button', { className: 'open', title: '点一下修改、替换或移除，按住上下拖动可以换顺序（键盘：Alt+↑/↓）', onclick: () => editMember(m), onkeydown: (e) => nudgeMember(e, m) }, avatar(m.name, { size: 44, state: st.state }),
        el('span', {}, el('b', { textContent: m.name }), el('small', { className: st.state, textContent: [st.label, st.state === 'online' && (lastModel(m) ?? modelOf(m))].filter(Boolean).join(' · ') }))),
      m.enabled && el('button', { className: 'say', textContent: '发言', title: `让${m.name}现在发言`, disabled: st.state !== 'online', onclick: attempt(() => api('POST', `/members/${m.id}/speak`)) }),
      el('button', { className: 'more', textContent: '⋯', title: '替换或移除', ariaLabel: `替换或移除${m.name}`, onclick: () => editMember(m) }));
    li.dataset.id = m.id;
    return li;
  }));
}

const orderMembers = attempt(async (ids) => {
  const old = S.members;
  S.members = ids.map(memberById);
  renderMembers();
  try { await roomApi('members/order', { ids }); } catch (e) { S.members = old; renderMembers(); throw e; }
});

function dragMember(e, li) {
  if (e.button !== 0 || e.pointerType === 'touch' || e.target.closest('.say, .more')) return;
  const list = $('member-list');
  const from = e.clientY;
  const move = (ev) => {
    if (!S.dragging) {
      if (Math.abs(ev.clientY - from) < 6) return;
      S.dragging = true;
      li.classList.add('dragging');
    }
    const others = [...list.children].filter((x) => x !== li);
    const next = others.find((x) => { const r = x.getBoundingClientRect(); return ev.clientY < r.top + r.height / 2; }) ?? null;
    if (li.nextElementSibling !== next) list.insertBefore(li, next);
  };
  const end = (ev) => {
    if (ev.type === 'keydown' && ev.key !== 'Escape') return;
    for (const t of ['pointermove', 'pointerup', 'pointercancel', 'blur', 'keydown']) removeEventListener(t, t === 'pointermove' ? move : end);
    if (!S.dragging) return;
    S.dragging = false;
    // Letting go is not a click on the member.
    const stop = (c) => { c.stopPropagation(); c.preventDefault(); };
    addEventListener('click', stop, true);
    setTimeout(() => removeEventListener('click', stop, true));
    const ids = [...list.children].map((x) => Number(x.dataset.id));
    const same = ids.length === S.members.length && ids.every(memberById);
    if (ev.type === 'pointerup' && same && ids.some((id, i) => id !== S.members[i].id)) orderMembers(ids);
    else renderMembers();
  };
  addEventListener('pointermove', move);
  for (const t of ['pointerup', 'pointercancel', 'blur', 'keydown']) addEventListener(t, end);
}

async function nudgeMember(e, m) {
  const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
  if (!e.altKey || !step) return;
  e.preventDefault();
  const ids = S.members.map((x) => x.id);
  const i = ids.indexOf(m.id);
  if (!ids[i + step]) return;
  [ids[i], ids[i + step]] = [ids[i + step], ids[i]];
  await orderMembers(ids);
  $('member-list').querySelector(`[data-id="${m.id}"] .open`)?.focus();
}

function renderUsage() {
  $('connect-gemini').hidden = !geminiNeedsKey();
  const bar = (label, v) => {
    if (v == null) return null;
    const fill = el('i');
    fill.style.width = `${Math.min(100, v * 100)}%`;
    return el('label', {}, label, el('span', { textContent: `已用 ${Math.round(v * 100)}%` }), el('span', { className: `meter${v > 0.8 ? ' high' : ''}` }, fill));
  };
  $('usage').replaceChildren(...S.adapters.filter((a) => a.company && (a.id === 'claude-code' || S.members.some((m) => m.adapter === a.id))).flatMap(({ id, status: st }) => [
    el('p', { textContent: st.state === 'limited' ? `${st.detail}，${when(st.resetsAt)}恢复` : st.detail }),
    st.state !== 'limited' && bar('5 小时', st.usage?.fiveHour), st.state !== 'limited' && bar('每周', st.usage?.sevenDay),
    id !== 'gemini' && !st.usage && st.state === 'online' && el('p', { className: 'muted', textContent: '发言后显示用量' }),
    st.needsKey && el('button', { className: 'link', textContent: '重新填写 key', onclick: connectGemini }),
    st.needsLogin && id === 'claude-code' && el('button', { className: 'primary', textContent: '登录 Claude', onclick: login }),
  ]).filter(Boolean), el('button', { className: 'link', textContent: '刷新额度', onclick: attempt(() => loadAdapters(true)) }));
}
const login = attempt(async (event) => {
  event.target.disabled = true;
  event.target.textContent = '请在浏览器中完成登录…';
  try { await api('POST', '/adapters/claude-code/login'); } finally { await loadAdapters(); }
});

/** The setting that caps the turns in the current mode. */
const turnCap = () => ({ key: 'maxTurns', value: S.room.maxTurns, min: 1, max: 20 });

function renderSettings() {
  const { mode } = S.room;
  const cap = turnCap();
  document.querySelector(`#mode input[value=${S.room.mode}]`).checked = true;
  $('turns').textContent = cap.value;
  $('turns-less').disabled = cap.value <= cap.min;
  $('turns-more').disabled = cap.value >= cap.max;
  $('web').checked = S.room.web;
  $('web-help').textContent = `目前只有 ${[...new Set(S.adapters.filter((a) => a.web).map((a) => a.id === 'claude-code' ? 'Claude' : a.label))].join('、') || 'Claude'} 能查`;
  $('mode-help').textContent = mode === 'auto' ? '你说一句话，每位 AI 都会参与，自己接话、反驳，谈拢了给你一个结论。你要做出东西时，他们先谈好做法，再由一位分工、做完向你汇报。小问题只由一位回答。用 @ 指定谁开头。' : '每次只由一位 AI 回答，最省额度。用 @ 可以指定谁来答。';
  $('work').checked = S.room.work;
  $('open-folder').hidden = !S.room.work;
  $('work-help').textContent = S.room.work ? (canWork() ? '目前只有 Claude 能动手' : '没有能动手的成员，请加入 Claude') : '让 AI 写文件，默认关闭';
  renderHint();
  $('summary-text').replaceChildren(S.room.summary ? markdown(S.room.summary) : '讨论变长后，较早的内容会压缩成摘要，之后只发送摘要和最近的消息，节省额度。');
}

function renderHint() {
  const on = !!voice;
  const active = S.members.filter((m) => m.enabled).length;
  $('hint').className = on ? 'listening' : '';
  $('hint').textContent = on ? '正在听，再点一次麦克风结束。识别的文字可以修改，不会自动发送。'
    : S.room.mode === 'auto' && active > 1 && S.room.maxTurns > 1 ? `他们会自己讨论，最多 ${S.room.maxTurns} 次发言，谈拢就停` : '预计 1 次 AI 发言';
}

function renderStatus() { renderHeader(); renderTrack(); renderMembers(); }
function renderAll() { renderRooms(); renderMessages(); renderStatus(); renderSettings(); renderUsage(); }

// ---- Loading ----

let opening = 0;
async function openRoom(id, { keepScroll = false } = {}) {
  const ticket = ++opening;
  const data = await api('GET', `/rooms/${id}`);
  if (ticket !== opening) return; // another room was opened meanwhile
  if (S.room?.id !== id) {
    endVoice();
    unfolded.clear();
    drafts.set(S.room?.id, input.value);
    input.value = drafts.get(id) ?? '';
    $('rooms').classList.remove('open');
  }
  Object.assign(S, data, { more: data.messages.length === PAGE });
  composed();
  S.unread.delete(id);
  localStorage.setItem('room', id);
  following(renderAll, !keepScroll);
}

async function loadRooms() {
  S.rooms = await api('GET', '/rooms');
  if (!S.rooms.length) { await api('POST', '/rooms', {}); S.rooms = await api('GET', '/rooms'); }
  const current = S.rooms.find((r) => r.id === S.room?.id);
  if (current) {
    S.room = current;
    renderRooms(); renderHeader(); renderSettings();
  } else {
    const saved = Number(localStorage.getItem('room'));
    await openRoom((S.rooms.find((r) => r.id === saved) ?? S.rooms[0]).id);
  }
}

async function loadAdapters(force = false) {
  S.adapters = await api('GET', `/adapters${force ? '?force' : ''}`);
  if (S.adapters.some((a) => a.status.soon)) setTimeout(attempt(() => loadAdapters()), 5000);
  renderMembers(); renderTrack(); renderUsage(); renderEmpty(); renderSettings();
}

const handlers = {
  rooms: loadRooms,
  adapters: () => loadAdapters(),
  members: async (e) => {
    loadRooms(); // the faces in the list
    if (e.roomId !== S.room?.id) return;
    S.members = (await api('GET', `/rooms/${e.roomId}`)).members;
    following(renderMessages);
    renderStatus();
    renderSettings();
  },
  message: ({ roomId, message }) => {
    const r = S.rooms.find((x) => x.id === roomId);
    if (r) Object.assign(r, { preview: `${message.authorName}：${message.text}`.replace(/[*`#>|]+/g, '').replace(/\s+/g, ' ').slice(0, 80), updatedAt: message.createdAt });
    if (roomId !== S.room?.id) S.unread.add(roomId);
    else {
      if (message.authorType === 'user') S.messages = S.messages.filter((m) => m.status !== 'sending');
      if (message.authorType === 'ai') {
        S.live = null;
        S.arrived = message.id;
        unfolded.add(message.id); // it was read while it was written, so it does not fold under the reader
        if (message.kind === 'conclusion') unfolded.add(`process ${message.id}`);
      }
      S.messages.push(message);
      following(renderMessages, message.authorType === 'user');
      renderTrack();
    }
    renderRooms();
  },
  removed: ({ roomId, id }) => {
    if (roomId !== S.room?.id) return;
    S.messages = S.messages.filter((m) => m.id !== id);
    following(renderMessages);
  },
  run: (e) => {
    if (e.live) S.busy.set(e.roomId, e.live.name); else S.busy.delete(e.roomId);
    renderRooms();
    if (e.roomId !== S.room?.id) return;
    S.run = e.run; S.live = e.live;
    following(() => { renderLive(); renderStatus(); });
  },
  delta: (e) => {
    if (e.roomId !== S.room?.id || !S.live) return;
    S.live.text += e.text;
    liveFrame ||= requestAnimationFrame(() => following(renderLive));
  },
  changes: ({ roomId, id }) => {
    const m = roomId === S.room?.id && S.messages.find((x) => x.id === id);
    if (m) { m.changes.undone = true; following(renderMessages); }
  },
  summary: (e) => { if (e.roomId === S.room?.id) { S.room.summary = e.summary; renderSettings(); } },
};

function connect() {
  const events = new EventSource('/api/events');
  let lost = false;
  events.onmessage = (m) => { const e = JSON.parse(m.data); attempt(handlers[e.type])(e); };
  events.onerror = () => { lost = true; $('room-sub').textContent = '连接已断开，正在重连…'; };
  events.onopen = attempt(async () => {
    if (!lost) return;
    lost = false;
    await loadRooms(); await loadAdapters();
    await openRoom(S.room.id, { keepScroll: true });
  });
}

// ---- Voice ----

let voice = null; // the recognition in progress
let localVoice = false;
if (voiceSupported) voiceIsLocal().then((yes) => { localVoice = yes; });

function renderMic() {
  const label = !voiceSupported ? '这个浏览器不支持语音输入，请用 Edge 打开' : voice ? '结束语音输入' : '语音输入';
  $('mic').title = label;
  $('mic').setAttribute('aria-label', label);
  $('mic').setAttribute('aria-pressed', !!voice);
  $('box').classList.toggle('listening', !!voice);
  if (S.room) renderHint();
}
/** Drops the recognition, so late words can't land in a sent or other message. */
function endVoice() {
  if (!voice) return;
  const v = voice;
  voice = null;
  v.cancel();
  renderMic();
}
$('mic').onclick = attempt(async () => {
  if (!voiceSupported) return toast('这个浏览器不支持语音输入，请用 Microsoft Edge 打开 AI Boardroom。');
  if (voice) return voice.stop();
  if (!localVoice && localStorage.getItem('voice-ok') !== '1') {
    const ok = await confirmed('使用语音输入？', '你点麦克风后说的话，会由浏览器发给它的在线语音服务转成文字（Edge 是微软，Chrome 是谷歌）。免费，不用 Claude 额度。AI Boardroom 不保存录音，再点一次麦克风就停止。', '开始使用', false);
    if (!ok) return;
    localStorage.setItem('voice-ok', '1');
  }
  // The words go where the cursor is, between the text already there.
  const before = input.value.slice(0, input.selectionStart);
  const after = input.value.slice(input.selectionEnd);
  const mine = listen({
    local: localVoice,
    onText: (text) => {
      if (voice !== mine) return;
      input.value = before + text + after;
      input.setSelectionRange(before.length + text.length, before.length + text.length);
      composed();
    },
    onEnd: (message) => {
      if (voice !== mine) return;
      voice = null;
      renderMic();
      input.focus();
      if (message) toast(message);
    },
  });
  voice = mine;
  renderMic();
  input.focus();
});

// ---- Files ----

const waitingFiles = new Map(); // roomId -> files picked but not sent
const attached = () => waitingFiles.get(S.room?.id) ?? [];

function renderAttached() {
  $('attached').hidden = !attached().length;
  $('attached').replaceChildren(...attached().map((f) => {
    const remove = el('button', { type: 'button', title: '移除', onclick: attempt(async () => {
      waitingFiles.set(S.room.id, attached().filter((x) => x !== f));
      f.removed = true;
      composed();
      if (f.id) await api('DELETE', `/files/${f.id}`);
    }) }, icon('close'));
    remove.setAttribute('aria-label', `移除 ${f.name}`);
    return fileChip(f, remove);
  }));
}
const addFiles = attempt(async (list) => {
  const roomId = S.room.id;
  const picked = [...list];
  if (attached().length + picked.length > 10) throw new Error('一次最多发 10 个文件');
  await Promise.all(picked.map(async (blob) => {
    const f = { name: blob.name };
    waitingFiles.set(roomId, [...(waitingFiles.get(roomId) ?? []), f]);
    composed();
    try {
      if (blob.size > 10_000_000) throw new Error(`“${blob.name}”超过 10 MB`);
      const res = await fetch(`/api/rooms/${roomId}/files?name=${encodeURIComponent(blob.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: blob });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      Object.assign(f, data);
      if (f.removed) await api('DELETE', `/files/${f.id}`);
    } catch (e) {
      waitingFiles.set(roomId, waitingFiles.get(roomId).filter((x) => x !== f));
      toast(e instanceof TypeError ? '上传失败，请再试一次' : e.message);
    }
    composed();
  }));
});
$('attach').onclick = () => $('file').click();
$('file').onchange = () => { addFiles($('file').files); $('file').value = ''; };
document.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); $('chat').classList.add('dropping'); } });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('chat').classList.remove('dropping'); });
document.addEventListener('drop', (e) => {
  $('chat').classList.remove('dropping');
  if (e.dataTransfer.files.length) { e.preventDefault(); addFiles(e.dataTransfer.files); }
});

// ---- Composer ----

const input = $('input');
const menu = $('mention-menu');
const drafts = new Map();
let choice = 0;

function composed() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 1}px`; // one more, as a screen scale of 150 % rounds down
  const files = attached();
  $('send').disabled = !(input.value.trim() || files.length) || files.some((f) => !f.id);
  if (S.room) renderAttached();
}
const mentionQuery = () => input.value.slice(0, input.selectionStart).match(/@([^\s@]*)$/)?.[1];

function updateMenu() {
  const q = mentionQuery();
  const active = S.members.filter((m) => m.enabled).map((m) => m.name);
  const options = q == null ? [] : [...active, ...(active.length > 1 ? ['所有人'] : [])].filter((n) => n.toLowerCase().includes(q.toLowerCase()) && n !== q);
  choice = Math.min(choice, Math.max(0, options.length - 1));
  menu.hidden = !options.length;
  menu.replaceChildren(...options.map((n, i) => {
    const li = el('li', { onmousedown: (e) => { e.preventDefault(); pick(n); } }, n === '所有人' ? group(S.members.filter((m) => m.enabled)) : avatar(n, { size: 30 }), n);
    li.dataset.name = n;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', i === choice);
    return li;
  }));
}
function pick(name) {
  const end = input.selectionStart;
  input.setRangeText(`${name} `, end - mentionQuery().length, end, 'end');
  choice = 0;
  updateMenu(); composed();
}

// Typing while listening ends it: the two would overwrite each other.
input.addEventListener('input', () => { endVoice(); choice = 0; composed(); updateMenu(); });
input.addEventListener('paste', (e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } });
input.addEventListener('blur', () => { menu.hidden = true; });
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return; // Enter confirms a Chinese input-method choice
  if (!menu.hidden) {
    const n = menu.children.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); choice = (choice + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; return updateMenu(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return pick(menu.children[choice].dataset.name); }
    if (e.key === 'Escape') { menu.hidden = true; return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('composer').requestSubmit(); }
});
$('composer').addEventListener('submit', attempt(async (e) => {
  e.preventDefault();
  if ($('send').disabled) return;
  const roomId = S.room.id;
  const files = attached();
  const text = input.value.trim() || '请看看这些文件，告诉我重点和问题。';
  // "Do it" is all the user should have to say. If they refuse, it is still sent, as talk.
  if (S.room.mode === 'auto' && !S.room.work && canWork() && GO.test(text) && !/[?？吗]/.test(text)) await allowWork();
  waitingFiles.delete(roomId);
  endVoice();
  input.value = '';
  composed();
  S.messages.push({ authorType: 'user', authorName: '用户', text, files, status: 'sending', createdAt: Date.now() });
  following(renderMessages, true);
  try { await roomApi('messages', { text, fileIds: files.map((f) => f.id) }); } catch (error) {
    waitingFiles.set(roomId, files);
    if (S.room.id === roomId) {
      S.messages = S.messages.filter((m) => m.status !== 'sending');
      renderMessages();
      input.value ||= text;
      composed();
    }
    throw error;
  }
}));

$('older').onclick = attempt(async () => {
  const roomId = S.room.id;
  const older = await api('GET', `/rooms/${roomId}/messages?before=${S.messages[0].id}`);
  if (S.room.id !== roomId) return;
  const fromBottom = scroller.scrollHeight - scroller.scrollTop;
  S.more = older.length === PAGE;
  S.messages.unshift(...older);
  renderMessages();
  scroller.scrollTop = scroller.scrollHeight - fromBottom;
});

// ---- Dialogs and settings ----

for (const d of document.querySelectorAll('dialog')) d.querySelector('.cancel')?.addEventListener('click', () => d.close());

/** Opens a dialog; `save` runs on submit and its error is shown inside. */
function openForm(dialog, save) {
  const error = dialog.querySelector('.error');
  error.textContent = '';
  dialog.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    try { await save(); dialog.close(); } catch (err) { error.textContent = err.message; }
  };
  dialog.showModal();
}
function confirmed(title, message, yes, danger = true) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = message;
  $('confirm-yes').textContent = yes;
  $('confirm-yes').className = danger ? 'danger' : 'primary';
  const d = $('confirm-dialog');
  d.returnValue = 'no';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true }));
}

$('new-room').onclick = attempt(async () => {
  const blank = S.rooms.find((r) => !r.preview && r.autoName); // reuse an unused one
  await openRoom((blank ?? await api('POST', '/rooms', {})).id);
  input.focus();
});
$('room-menu').addEventListener('click', (e) => { if (e.target.closest('div')) $('room-menu').open = false; });
document.addEventListener('click', (e) => { if (!$('room-menu').contains(e.target)) $('room-menu').open = false; });
$('rename-room').onclick = () => {
  $('room-dialog-name').value = S.room.name;
  openForm($('room-dialog'), () => api('PATCH', `/rooms/${S.room.id}`, { name: $('room-dialog-name').value }));
};
$('delete-room').onclick = attempt(async () => {
  const { id, name } = S.room;
  if (await confirmed('删除聊天室？', `“${name}”和其中全部聊天记录会被删除，无法恢复。${S.room.workDir ? '工作文件夹里的文件会留着。' : ''}`, '删除')) await api('DELETE', `/rooms/${id}`);
});

function fillModels(selected) {
  const a = S.adapters.find((x) => x.id === $('member-adapter').value);
  $('member-model').replaceChildren(...a.models.map((m) => el('option', { value: m.id, textContent: m.label })));
  if (selected) $('member-model').value = selected;
}

/** Whether somebody in the room can write files, not counting `without`. */
const canWork = (without) => S.members.some((m) => m.enabled && m.id !== without?.id && adapterOf(m)?.work);
const NO_WORKER = '这里就没有能写文件的 AI 了，“可以动手做东西”会用不了，要再加入 Claude 才行。';
const NAMES = { 'claude-code': 'Claude', 'codex-cli': 'GPT', gemini: 'Gemini', simulated: '模拟' };

function editMember(m) {
  $('member-dialog-title').textContent = m ? '编辑成员' : '添加成员';
  $('member-name').value = m?.name ?? '';
  $('member-enabled').checked = m?.enabled ?? true;
  $('member-enabled-row').hidden = !m;
  $('member-adapter').replaceChildren(...S.adapters.map((a) => el('option', { value: a.id, textContent: a.label })));
  $('member-adapter').value = m?.adapter ?? 'claude-code';
  $('member-help').hidden = !m;
  $('member-adapter').onchange = () => {
    fillModels();
    const adapter = $('member-adapter').value;
    if (!m) return;
    if (adapter === m.adapter) { $('member-name').value = m.name; return fillModels(m.model); }
    // Another AI gets its own name, so that nobody takes the old messages for its words.
    const free = (n) => !S.members.some((x) => x.name === n);
    const base = NAMES[adapter] ?? adapter;
    $('member-name').value = [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map((i) => `${base}-${i}`)].find(free) ?? base;
  };
  fillModels(m?.model);
  $('member-delete').hidden = !m;
  $('member-delete').onclick = attempt(async () => {
    $('member-dialog').close();
    if (await confirmed(`移除${m.name}？`, `只离开这个聊天室，说过的话会保留，以后也可以再加回来。${S.live?.memberId === m.id ? '它正在做的这一步会马上停下，需要的话由别的成员接手。' : ''}${S.room.work && canWork() && !canWork(m) ? `\n\n移除后，${NO_WORKER}` : ''}`, '移除')) await api('DELETE', `/members/${m.id}`);
  });
  openForm($('member-dialog'), () => {
    const adapter = $('member-adapter').value;
    const body = { name: $('member-name').value, model: $('member-model').value, enabled: $('member-enabled').checked };
    if (!m) return api('POST', `/rooms/${S.room.id}/members`, { ...body, adapter });
    const other = adapter !== m.adapter;
    const lost = S.room.work && canWork() && !canWork(m) && !(other ? S.adapters.find((a) => a.id === adapter)?.work : body.enabled);
    const save = other ? api('POST', `/members/${m.id}/replace`, { ...body, adapter }) : api('PATCH', `/members/${m.id}`, body);
    return save.then(() => { if (lost) toast(NO_WORKER); });
  });
}
$('add-member').onclick = () => editMember(null);
function connectGemini() {
  $('gemini-key').value = '';
  openForm($('gemini-dialog'), async () => {
    const roomId = S.room.id;
    await api('POST', '/adapters/gemini/key', { key: $('gemini-key').value.trim() });
    $('gemini-key').value = '';
    if (!S.members.some((m) => m.adapter === 'gemini') && !S.members.some((m) => m.name === 'Gemini')) await api('POST', `/rooms/${roomId}/members`, { name: 'Gemini', adapter: 'gemini' });
    toast('Gemini 已连接，并加入了这个聊天室');
  });
}
$('connect-gemini').onclick = connectGemini;

const saveRoom = attempt(async (patch) => { Object.assign(S.room, await api('PATCH', `/rooms/${S.room.id}`, patch)); renderSettings(); renderTrack(); });
$('mode').onchange = async (e) => { await saveRoom({ mode: e.target.value }); renderEmpty(); };
$('turns-less').onclick = () => saveRoom({ [turnCap().key]: turnCap().value - 1 });
$('turns-more').onclick = () => saveRoom({ [turnCap().key]: turnCap().value + 1 });
$('web').onchange = (e) => saveRoom({ web: e.target.checked });
/** Asks once per room; false if the user says no. */
const GO = /去做|动手做|做出来|开始做|帮我做[一个份张出]/;
async function allowWork() {
  if (!await confirmed('让 AI 在这个聊天室里动手做东西？', '会为这个聊天室建一个专用文件夹。AI 可以在里面新建和修改文件，每次改动都会列出来，可以撤销。运行命令、删除文件、打开网页，或者碰文件夹外面的东西，每次都要你点“允许”。做完会换一位检查，有问题就改，直到通过或到发言上限。动手比聊天更耗 Claude 额度。', '打开', false)) return false;
  await saveRoom({ work: true, mode: 'auto' });
  return S.room.work;
}
$('work').onchange = async (e) => {
  if (!e.target.checked) return saveRoom({ work: false });
  e.target.checked = await allowWork();
};
// ---- About the user ----
async function loadAbout() {
  S.about = (await api('GET', '/about')).text;
  $('about').textContent = S.about ? '关于我 ✓' : '关于我：让他们先认识你';
}
$('about').onclick = attempt(async () => {
  await loadAbout();
  $('about-text').value = S.about;
  openForm($('about-dialog'), async () => { await api('POST', '/about', { text: $('about-text').value }); await loadAbout(); toast(S.about ? '保存了，他们下次发言就会看到' : '已清空'); });
});
$('about-copy').onclick = attempt(async () => {
  await navigator.clipboard.writeText('根据你对我的了解，用第一人称写一段 300 字以内的自我介绍，给别的 AI 看：我是谁、在做什么、想达到什么、有什么限制、喜欢怎样的回答。只写你确定的，不要写密码、证件、银行、住址、健康这类隐私，也不要写别人的名字。');
  toast('复制好了，去网页上的 Claude 或 ChatGPT 粘贴');
});
attempt(loadAbout)();

$('open-folder').onclick = attempt(() => roomApi('open-folder'));
async function loadBackup() {
  const { backup } = await api('GET', '/health');
  $('backup').hidden = !backup;
  if (!backup) return;
  $('backup').className = backup.error ? 'bad' : '';
  $('backup').textContent = backup.error ? `备份没有成功：${backup.error}` : backup.at ? `聊天记录已备份 ${clock(backup.at)}` : '正在备份聊天记录…';
  $('backup').title = `每小时更新一次，保留最近 14 天。\n${backup.dir}`;
}
setTimeout(attempt(loadBackup), 1500);
setInterval(attempt(loadBackup), 5 * 60_000);
setInterval(attempt(() => loadAdapters()), 5 * 60_000); // notices when a quota is back
$('toggle-side').onclick = () => $('app').classList.toggle('no-side');
$('toggle-rooms').onclick = () => $('rooms').classList.toggle('open');
const THEMES = { auto: '跟随系统', light: '浅色', dark: '深色' };
function renderTheme() {
  const t = document.documentElement.dataset.theme;
  $('theme').replaceChildren(icon(t));
  $('theme').title = `外观：${THEMES[t]}`;
  $('theme').setAttribute('aria-label', $('theme').title);
}
$('theme').onclick = () => {
  const all = Object.keys(THEMES);
  const next = all[(all.indexOf(document.documentElement.dataset.theme) + 1) % all.length];
  document.documentElement.dataset.theme = next;
  localStorage.setItem('theme', next);
  renderTheme();
  toast(`外观：${THEMES[next]}`);
};
renderTheme();
document.querySelector(`#size input[value=${document.documentElement.dataset.size}]`).checked = true;
$('size').onchange = (e) => { document.documentElement.dataset.size = e.target.value; localStorage.setItem('size', e.target.value); composed(); };
renderMic();

// On a narrow window the panel covers the chat, so it starts closed there.
const narrow = matchMedia('(max-width: 1080px)');
const fitSide = () => $('app').classList.toggle('no-side', narrow.matches);
narrow.addEventListener('change', fitSide);
fitSide();

attempt(async () => {
  await loadRooms(); // show the chat first; checking the sign-in takes a moment
  connect();
  input.focus();
  await loadAdapters();
})();
