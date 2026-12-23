import { markdown } from './markdown.js';

const $ = (id) => document.getElementById(id);
const S = {
  rooms: [], adapters: [], teams: [],
  room: null, members: [], messages: [], run: null, live: null, more: false,
  busy: new Map(), // roomId -> who is speaking there
  unread: new Set(),
};
const PAGE = 100;
const EXAMPLES = [
  '我想用业余时间做一个副业，每周只有 10 小时，应该从什么开始？',
  '小团队做内部工具，应该自己开发，还是买现成的软件？',
  '帮我评审这个计划，找出最大的风险：',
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

const COLORS = ['#2f7fd1', '#c4512d', '#2c8a57', '#8a56c2', '#b0457f', '#a06a10', '#1f8493', '#5b6fd0'];
function colorOf(name) {
  const i = S.members.findIndex((m) => m.name === name); // members of a room never share a colour until they run out
  if (i >= 0) return COLORS[i % COLORS.length];
  return COLORS[[...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7) % COLORS.length];
}
function avatar(name, { small = false, state, color = colorOf(name) } = {}) {
  const a = el('span', { className: `avatar${small ? ' small' : ''}`, textContent: [...name][0]?.toUpperCase() ?? '?' }, state && el('i', { className: state }));
  a.style.background = color;
  a.setAttribute('aria-hidden', 'true');
  return a;
}

const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
function dayName(ms) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86400000);
  return days === 0 ? '今天' : days === 1 ? '昨天' : new Date(ms).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
}
const adapterOf = (m) => S.adapters.find((a) => a.id === m?.adapter);
const modelOf = (m) => adapterOf(m)?.models.find((x) => x.id === m.model)?.label.replace(/（.*/, '') ?? '';
const memberById = (id) => S.members.find((m) => m.id === id);
const names = () => [...S.members.map((m) => m.name), '所有人'];
const VERB = { thinking: '正在思考', replying: '正在回复', summarizing: '正在整理前文' };
const phase = () => (S.live?.text ? 'replying' : S.live?.phase);

// ---- Rooms ----

function renderRooms() {
  $('room-list').replaceChildren(...S.rooms.map((r) => {
    const busy = S.busy.get(r.id);
    const b = el('button', { onclick: attempt(() => openRoom(r.id)) },
      avatar(r.name, { color: COLORS[r.id % COLORS.length] }),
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

function messageNode(m, previous) {
  if (m.authorType === 'system') {
    const who = m.kind === 'error' && memberById(m.memberId);
    return el('li', { className: 'note' }, el('span', {}, m.text,
      who && el('button', { className: 'link', textContent: '重试', onclick: attempt(() => api('POST', `/members/${who.id}/speak`)) })));
  }
  const user = m.authorType === 'user';
  const first = !sameGroup(previous, m);
  const name = el('b', { textContent: m.authorName });
  name.style.color = `color-mix(in oklab, ${colorOf(m.authorName)} 78%, var(--text))`;
  const li = el('li', { className: [m.authorType, first && 'first', m.status, m.kind].filter(Boolean).join(' ') },
    !user && avatar(m.authorName),
    el('div', { className: 'content' },
      !user && first && el('div', { className: 'who' }, name, m.model, m.kind === 'conclusion' && el('span', { className: 'tag', textContent: '结论' })),
      el('div', { className: 'bubble' }, markdown(m.text, names())),
      el('div', { className: 'stamp' }, m.status === 'sending' ? '正在发送' : clock(m.createdAt), m.status === 'interrupted' && '已中断',
        !user && copyButton(m.text))));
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
  S.messages.forEach((m, i) => {
    const previous = S.messages[i - 1];
    if (!previous || dayName(previous.createdAt) !== dayName(m.createdAt)) nodes.push(el('li', { className: 'day', textContent: dayName(m.createdAt) }));
    nodes.push(messageNode(m, previous));
  });
  $('messages').replaceChildren(...nodes);
  renderEmpty();
  renderLive();
}

function renderEmpty() {
  const empty = !S.messages.length && !S.live;
  $('empty').hidden = !empty;
  if (!empty) return;
  const active = S.members.filter((m) => m.enabled);
  $('empty').replaceChildren(
    el('h3', { textContent: active.length > 1 ? '把问题交给他们讨论' : active.length ? `和 ${active[0].name} 聊聊` : '先在右侧添加一位 AI 成员' }),
    el('div', { className: 'cast' }, ...active.map((m) => el('div', {}, avatar(m.name),
      el('div', {}, el('b', { textContent: m.name }), el('p', { textContent: (m.persona || modelOf(m)).split('。')[0] }))))),
    el('p', { className: 'muted', textContent: '可以从这些问题开始' }),
    el('div', { className: 'ideas' }, ...EXAMPLES.map((t) => el('button', { textContent: t, onclick: () => { input.value = t; input.focus(); composed(); } }))));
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
  const bubble = node.querySelector('.bubble');
  if (S.live.text) return bubble.replaceChildren(markdown(S.live.text, names()));
  if (!bubble.querySelector('.dots')) bubble.replaceChildren(el('span', { className: 'thinking' }, el('span', { className: 'dots' }, el('i'), el('i'), el('i')), el('span', { className: 'elapsed' })));
  const seconds = Math.floor((Date.now() - S.live.since) / 1000);
  bubble.querySelector('.elapsed').textContent = `${VERB[phase()]}${seconds > 2 ? ` ${seconds} 秒` : ''}`;
}
setInterval(() => { if (S.live && !S.live.text) renderLive(); }, 1000);

// ---- Header, progress and next steps ----

function renderHeader() {
  $('room-name').textContent = S.room.name;
  document.title = `${S.live ? '● ' : ''}${S.room.name} · AI Boardroom`;
  const active = S.members.filter((m) => m.enabled).map((m) => m.name);
  $('room-sub').textContent = S.live ? `${S.live.name} ${VERB[phase()]}…` : active.join('、') || '还没有 AI 成员';
}

function step(member, state) {
  return el('span', { className: `step ${state}` }, member ? avatar(member.name, { small: true }) : el('span', { className: 'blank' }),
    member && el('span', { textContent: member.name }), state === 'done' && icon('check'));
}

function renderTrack() {
  const { run, live, members } = S;
  const act = (label, action, className = '') => el('button', { type: 'button', textContent: label, className, onclick: attempt(() => roomApi(action)) });
  const parts = [];
  if (run && (run.total > 1 || run.paused || live)) {
    if (run.total > 1) {
      const host = members.find((m) => m.host && m.enabled);
      parts.push(...run.spoken.map((id) => step(memberById(id), 'done')));
      const left = run.remaining - (live ? 1 : 0);
      if (live) parts.push(step(memberById(live.memberId), 'now'));
      for (let i = 0; i < Math.min(left, 6); i++) parts.push(step(i === left - 1 && live?.memberId !== host?.id ? host : null, 'next'));
    }
    parts.push(el('span', { className: 'grow' }));
    if (run.paused) parts.push(el('span', { className: 'muted', textContent: '已暂停' }), act('继续', 'resume', 'primary'), act('结束', 'stop'));
    else parts.push(act('暂停', 'pause'));
  } else if (!run) {
    const last = S.messages.findLast((m) => m.authorType !== 'system');
    const active = members.filter((m) => m.enabled && adapterOf(m)?.status.state === 'online');
    const host = active.find((m) => m.host);
    const other = active.find((m) => !m.host && m.id !== last?.memberId);
    if (last && active.length > 1) {
      if (last.authorType === 'ai' && other && !last.kind) parts.push(el('button', { type: 'button', textContent: `让${other.name}回应`, onclick: attempt(() => api('POST', `/members/${other.id}/speak`)) }));
      parts.push(act(last.kind === 'conclusion' ? '再讨论一轮' : '开始讨论', 'discuss'));
      if (host && last.kind !== 'conclusion' && S.messages.filter((m) => m.authorType === 'ai').length > 1) parts.push(act('现在下结论', 'conclude'));
    }
  }
  $('track').replaceChildren(...parts);
  $('track').hidden = !parts.length;
}

// ---- Side panel ----

function memberState(m) {
  if (S.live?.memberId === m.id) return { state: phase(), label: VERB[phase()] };
  if (!m.enabled) return { state: 'offline', label: '不参加' };
  const st = adapterOf(m)?.status ?? { state: 'offline', detail: '正在检查状态…' };
  if (st.state === 'limited') return { state: 'limited', label: `额度受限，${clock(st.resetsAt)} 恢复` };
  if (st.state === 'online') return { state: 'online', label: '在线' };
  return { state: 'offline', label: st.detail || '离线' };
}

function renderMembers() {
  $('member-list').replaceChildren(...S.members.map((m) => {
    const st = memberState(m);
    return el('li', { className: m.enabled ? '' : 'off' },
      el('button', { className: 'open', title: '编辑成员', onclick: () => editMember(m) }, avatar(m.name, { state: st.state }),
        el('span', {}, el('b', { textContent: m.name }), el('small', { className: st.state, textContent: [st.label, st.state === 'online' && modelOf(m)].filter(Boolean).join(' · ') }))),
      m.enabled && el('button', { className: 'say', textContent: '发言', title: `让${m.name}现在发言`, disabled: st.state !== 'online', onclick: attempt(() => api('POST', `/members/${m.id}/speak`)) }));
  }));
}

function renderUsage() {
  const st = S.adapters.find((x) => x.id === 'claude-code')?.status;
  if (!st) return;
  const bar = (label, v) => {
    if (v == null) return null;
    const fill = el('i');
    fill.style.width = `${Math.min(100, v * 100)}%`;
    return el('label', {}, label, el('span', { textContent: `已用 ${Math.round(v * 100)}%` }), el('span', { className: `meter${v > 0.8 ? ' high' : ''}` }, fill));
  };
  $('usage').replaceChildren(...[
    el('p', { className: 'muted', textContent: st.state === 'limited' ? `额度已用完，${new Date(st.resetsAt).toLocaleString('zh-CN')} 恢复` : st.detail }),
    bar('5 小时', st.usage?.fiveHour), bar('每周', st.usage?.sevenDay),
    !st.usage && st.state === 'online' && el('p', { className: 'muted', textContent: 'Claude 发言后会显示用量。和你平时用 Claude 共用同一份额度。' }),
    st.needsLogin && el('button', { className: 'primary', textContent: '登录 Claude', onclick: login }),
  ].filter(Boolean));
}
const login = attempt(async (event) => {
  event.target.disabled = true;
  event.target.textContent = '请在浏览器中完成登录…';
  try { await api('POST', '/adapters/claude-code/login'); } finally { await loadAdapters(); }
});

function renderSettings() {
  const auto = S.room.mode === 'auto';
  document.querySelector(`#mode input[value=${S.room.mode}]`).checked = true;
  $('turns').textContent = S.room.maxTurns;
  $('turns-less').disabled = S.room.maxTurns <= 1;
  $('turns-more').disabled = S.room.maxTurns >= 20;
  $('hint').textContent = auto ? `自动模式：发送后大家会讨论，最多 ${S.room.maxTurns} 次发言` : '手动模式：发送后由一位 AI 回答';
  $('summary-text').replaceChildren(S.room.summary ? markdown(S.room.summary) : '讨论变长后，较早的内容会压缩成摘要，之后只发送摘要和最近的消息，节省额度。');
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
    drafts.set(S.room?.id, input.value);
    input.value = drafts.get(id) ?? '';
    composed();
    $('rooms').classList.remove('open');
  }
  Object.assign(S, data, { more: data.messages.length === PAGE });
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
  renderMembers(); renderTrack(); renderUsage();
}

const handlers = {
  rooms: loadRooms,
  adapters: () => loadAdapters(),
  members: async (e) => {
    if (e.roomId !== S.room?.id) return;
    S.members = (await api('GET', `/rooms/${e.roomId}`)).members;
    following(renderMessages);
    renderStatus();
  },
  message: ({ roomId, message }) => {
    const r = S.rooms.find((x) => x.id === roomId);
    if (r) Object.assign(r, { preview: `${message.authorName}：${message.text}`.replace(/[*`#>|]+/g, '').replace(/\s+/g, ' ').slice(0, 80), updatedAt: message.createdAt });
    if (roomId !== S.room?.id) S.unread.add(roomId);
    else {
      if (message.authorType === 'user') S.messages = S.messages.filter((m) => m.status !== 'sending');
      if (message.authorType === 'ai') S.live = null;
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

// ---- Composer ----

const input = $('input');
const menu = $('mention-menu');
const drafts = new Map();
let choice = 0;

function composed() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
  $('send').disabled = !input.value.trim();
}
const mentionQuery = () => input.value.slice(0, input.selectionStart).match(/@([^\s@]*)$/)?.[1];

function updateMenu() {
  const q = mentionQuery();
  const active = S.members.filter((m) => m.enabled).map((m) => m.name);
  const options = q == null ? [] : [...active, ...(active.length > 1 ? ['所有人'] : [])].filter((n) => n.toLowerCase().includes(q.toLowerCase()) && n !== q);
  choice = Math.min(choice, Math.max(0, options.length - 1));
  menu.hidden = !options.length;
  menu.replaceChildren(...options.map((n, i) => {
    const li = el('li', { onmousedown: (e) => { e.preventDefault(); pick(n); } }, avatar(n, { small: true }), n);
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

input.addEventListener('input', () => { choice = 0; composed(); updateMenu(); });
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
  const text = input.value.trim();
  if (!text) return;
  const roomId = S.room.id;
  input.value = '';
  composed();
  S.messages.push({ authorType: 'user', authorName: '用户', text, status: 'sending', createdAt: Date.now() });
  following(renderMessages, true);
  try { await roomApi('messages', { text }); } catch (error) {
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
function confirmed(message, yes) {
  $('confirm-text').textContent = message;
  $('confirm-yes').textContent = yes;
  const d = $('confirm-dialog');
  d.returnValue = 'no';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true }));
}

$('new-room').onclick = () => {
  $('teams').replaceChildren(...S.teams.map((t) => el('button', { type: 'button', onclick: attempt(async () => {
    $('new-dialog').close();
    await openRoom((await api('POST', '/rooms', { team: t.id })).id);
    input.focus();
  }) }, el('b', { textContent: t.label }), el('span', { textContent: t.description }))));
  $('new-dialog').showModal();
};
$('rename-room').onclick = () => {
  $('room-dialog-name').value = S.room.name;
  openForm($('room-dialog'), () => api('PATCH', `/rooms/${S.room.id}`, { name: $('room-dialog-name').value }));
};
$('delete-room').onclick = attempt(async () => {
  const { id, name } = S.room;
  if (await confirmed(`删除聊天室“${name}”和其中全部聊天记录？删除后无法恢复。`, '删除')) await api('DELETE', `/rooms/${id}`);
});

function fillModels(selected) {
  const a = S.adapters.find((x) => x.id === $('member-adapter').value);
  $('member-model').replaceChildren(...a.models.map((m) => el('option', { value: m.id, textContent: m.label })));
  if (selected) $('member-model').value = selected;
}
$('member-adapter').onchange = () => fillModels();

function editMember(m) {
  $('member-dialog-title').textContent = m ? '编辑成员' : '添加成员';
  $('member-name').value = m?.name ?? '';
  $('member-persona').value = m?.persona ?? '';
  $('member-host').checked = !!m?.host;
  $('member-enabled').checked = m?.enabled ?? true;
  $('member-enabled-row').hidden = !m;
  $('member-adapter').replaceChildren(...S.adapters.map((a) => el('option', { value: a.id, textContent: a.label })));
  $('member-adapter').value = m?.adapter ?? 'claude-code';
  $('member-adapter').disabled = !!m;
  fillModels(m?.model);
  $('member-delete').hidden = !m;
  $('member-delete').onclick = attempt(async () => {
    $('member-dialog').close();
    if (await confirmed(`把“${m.name}”移出这个聊天室？它说过的话会保留。`, '移除')) await api('DELETE', `/members/${m.id}`);
  });
  openForm($('member-dialog'), () => {
    const body = { name: $('member-name').value, model: $('member-model').value, persona: $('member-persona').value, host: $('member-host').checked, enabled: $('member-enabled').checked };
    return m ? api('PATCH', `/members/${m.id}`, body) : api('POST', `/rooms/${S.room.id}/members`, { ...body, adapter: $('member-adapter').value });
  });
}
$('add-member').onclick = () => editMember(null);

const saveRoom = attempt(async (patch) => { Object.assign(S.room, await api('PATCH', `/rooms/${S.room.id}`, patch)); renderSettings(); });
$('mode').onchange = (e) => saveRoom({ mode: e.target.value });
$('turns-less').onclick = () => saveRoom({ maxTurns: S.room.maxTurns - 1 });
$('turns-more').onclick = () => saveRoom({ maxTurns: S.room.maxTurns + 1 });
$('refresh').onclick = attempt(() => loadAdapters(true));
$('toggle-side').onclick = () => $('app').classList.toggle('no-side');
$('toggle-rooms').onclick = () => $('rooms').classList.toggle('open');
// On a narrow window the panel covers the chat, so it starts closed there.
const narrow = matchMedia('(max-width: 1080px)');
const fitSide = () => $('app').classList.toggle('no-side', narrow.matches);
narrow.addEventListener('change', fitSide);
fitSide();

attempt(async () => {
  S.teams = await api('GET', '/teams');
  await loadRooms(); // show the chat first; checking the sign-in takes a moment
  connect();
  input.focus();
  await loadAdapters();
})();
