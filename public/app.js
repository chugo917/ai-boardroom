const $ = (id) => document.getElementById(id);
const S = { rooms: [], adapters: [], room: null, members: [], messages: [], run: null, live: null, more: false };

async function api(method, url, body) {
  const res = await fetch(`/api${url}`, method === 'GET' ? {} : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}
const attempt = (fn) => async (...args) => {
  try { return await fn(...args); } catch (e) { toast(e instanceof TypeError ? '连接不上 AI Boardroom，请确认程序还在运行' : e.message); }
};

function el(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter((c) => c != null));
  return n;
}

/** A small, safe subset of Markdown: code, bold and headings. */
function rich(text) {
  const out = document.createDocumentFragment();
  text.split(/```/).forEach((part, i) => {
    if (i % 2) {
      out.append(el('pre', {}, el('code', { textContent: part.replace(/^[\w+-]*\n/, '').replace(/\n$/, '') })));
      return;
    }
    const plain = part.replace(/^#{1,6}\s+(.+)$/gm, '**$1**');
    for (const bit of plain.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (/^`[^`]+`$/.test(bit)) out.append(el('code', { textContent: bit.slice(1, -1) }));
      else if (/^\*\*[^*]+\*\*$/.test(bit)) out.append(el('b', { textContent: bit.slice(2, -2) }));
      else if (bit) out.append(bit);
    }
  });
  return out;
}

// ---- Rendering ----

const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const adapterOf = (m) => S.adapters.find((a) => a.id === m.adapter);

function renderRooms() {
  $('room-list').replaceChildren(...S.rooms.map((r) => {
    const b = el('button', { onclick: () => openRoom(r.id) }, el('strong', { textContent: r.name }), el('span', { textContent: r.preview }));
    b.setAttribute('aria-current', r.id === S.room?.id);
    return el('li', {}, b);
  }));
}

function messageNode(m) {
  if (m.authorType === 'system') return el('li', { className: 'system', textContent: m.text });
  const time = el('time', { textContent: clock(m.createdAt) });
  if (m.tokensIn) time.title = `输入 ${m.tokensIn} / 输出 ${m.tokensOut} tokens`;
  return el('li', { className: `${m.authorType} ${m.status}` },
    el('div', { className: 'meta' }, el('b', { textContent: m.authorType === 'user' ? '你' : m.authorName }), time,
      m.status === 'interrupted' ? el('span', { textContent: '已中断' }) : null),
    el('div', { className: 'bubble' }, rich(m.text)));
}

const atBottom = () => { const s = $('scroller'); return s.scrollHeight - s.scrollTop - s.clientHeight < 80; };
const toBottom = () => { $('scroller').scrollTop = $('scroller').scrollHeight; };

function renderMessages() {
  $('older').hidden = !S.more;
  $('messages').replaceChildren(...S.messages.map(messageNode));
  if (!S.messages.length) $('messages').append(el('li', { className: 'empty', textContent: '还没有消息。写下你想讨论的问题，用 @ 点名成员回答，或点右上角开始讨论。' }));
  renderLive();
}

function renderLive() {
  let node = $('live');
  if (!S.live) return node?.remove();
  if (!node) {
    node = el('li', { id: 'live', className: 'ai' }, el('div', { className: 'meta' }, el('b')), el('div', { className: 'bubble' }));
    $('messages').append(node);
  }
  node.querySelector('b').textContent = S.live.name;
  const bubble = node.querySelector('.bubble');
  if (S.live.text) bubble.replaceChildren(rich(S.live.text));
  else bubble.replaceChildren(el('span', { className: 'thinking', textContent: '正在思考…' }));
}

function memberState(m) {
  const st = adapterOf(m)?.status ?? { state: 'offline', detail: '' };
  if (S.live?.memberId === m.id) return S.live.text ? { state: 'replying', label: '正在回复' } : { state: 'thinking', label: '正在思考' };
  if (!m.enabled) return { state: 'offline', label: '已停用' };
  if (st.state === 'limited') return { state: 'limited', label: `额度受限，${clock(st.resetsAt)} 恢复` };
  if (st.state === 'online') return { state: 'online', label: '在线' };
  return { state: 'offline', label: st.detail || '离线' };
}

function renderMembers() {
  $('member-list').replaceChildren(...S.members.map((m) => {
    const st = memberState(m);
    const a = adapterOf(m);
    const model = a?.models.find((x) => x.id === m.model)?.label;
    return el('li', { className: m.enabled ? '' : 'off' },
      el('span', { className: `dot ${st.state}` }),
      el('button', { className: 'name', textContent: m.name, title: '编辑成员', onclick: () => editMember(m) }),
      m.enabled
        ? el('button', { className: 'say', textContent: '发言', title: `让 ${m.name} 现在发言`, disabled: st.state !== 'online', onclick: attempt(() => api('POST', `/members/${m.id}/speak`)) })
        : el('button', { className: 'say', textContent: '启用', onclick: attempt(() => api('PATCH', `/members/${m.id}`, { enabled: true })) }),
      el('small', { className: st.state, textContent: [st.label, model].filter(Boolean).join(' · ') }));
  }));
}

function renderUsage() {
  const a = S.adapters.find((x) => x.id === 'claude-code');
  const box = $('usage');
  if (!a) return box.replaceChildren();
  const st = a.status;
  const bar = (label, v) => v == null ? null : el('label', {}, label, el('span', { textContent: `已用 ${Math.round(v * 100)}%` }), el('progress', { max: 1, value: v }));
  const u = st.usage;
  box.replaceChildren(...[
    el('p', { className: 'muted', textContent: st.state === 'limited' ? `${st.detail}，${new Date(st.resetsAt).toLocaleString('zh-CN')} 恢复` : st.detail }),
    u ? bar('5 小时', u.fiveHour) : null,
    u ? bar('每周', u.sevenDay) : null,
    !u && st.state === 'online' ? el('p', { className: 'muted', textContent: 'Claude 发言后会显示用量。' }) : null,
    st.needsLogin ? el('button', { textContent: '登录 Claude', onclick: login }) : null,
  ].filter(Boolean));
}

const login = attempt(async (event) => {
  const b = event.target;
  b.disabled = true;
  b.textContent = '请在浏览器中完成登录…';
  try { await api('POST', '/adapters/claude-code/login'); } finally { await loadAdapters(); }
});

function renderHeader() {
  $('room-name').textContent = S.room.name;
  document.title = `${S.room.name} · AI Boardroom`;
  const { run, live } = S;
  const b = $('run-button');
  const act = (label, action, primary) => {
    b.textContent = label;
    b.className = primary ? 'primary' : '';
    b.onclick = attempt(() => api('POST', `/rooms/${S.room.id}/${action}`));
  };
  if (run?.paused) act('继续讨论', 'resume', true);
  else if (run) act('暂停讨论', 'pause');
  else act('开始讨论', 'discuss', true);
  $('run-status').textContent = run?.paused ? `已暂停，还剩 ${run.remaining} 次发言`
    : live ? `${live.name} ${live.text ? '正在回复' : '正在思考'}${run ? `（${run.total - run.remaining + 1}/${run.total}）` : ''}`
    : run ? '讨论进行中' : `${S.members.filter((m) => m.enabled).length} 位 AI 成员`;
}

function renderSettings() {
  const auto = S.room.mode === 'auto';
  document.querySelector(`#mode input[value=${S.room.mode}]`).checked = true;
  $('mode-help').textContent = auto ? '你发消息后，AI 成员会自动轮流讨论。' : '你发消息后，由一位 AI 回答。用 @ 可以指定谁来答，点“开始讨论”让大家轮流说。';
  $('hint').textContent = auto ? `Enter 发送，Shift+Enter 换行。发送后最多有 ${S.room.maxTurns} 次 AI 发言。` : 'Enter 发送，Shift+Enter 换行。发送后由一位 AI 回答，也可以用 @ 指定成员。';
  if (document.activeElement !== $('max-turns')) $('max-turns').value = S.room.maxTurns;
  $('summary-text').textContent = S.room.summary || '讨论变长后，较早的内容会压缩成摘要显示在这里。';
}

function renderAll() { renderRooms(); renderHeader(); renderMessages(); renderMembers(); renderSettings(); renderUsage(); }

// ---- Loading ----

let opening = 0;
async function openRoom(id, { keepScroll = false } = {}) {
  const ticket = ++opening;
  const data = await api('GET', `/rooms/${id}`);
  if (ticket !== opening) return; // another room was opened meanwhile
  const stick = !keepScroll || atBottom();
  const changed = S.room?.id !== id;
  Object.assign(S, data, { more: data.messages.length === 100 });
  if (changed) { $('input').value = ''; $('rooms').classList.remove('open'); }
  localStorage.setItem('room', id);
  renderAll();
  if (stick) toBottom();
}

async function loadRooms() {
  S.rooms = await api('GET', '/rooms');
  if (!S.rooms.length) { await api('POST', '/rooms', { name: '第一个聊天室' }); S.rooms = await api('GET', '/rooms'); }
  const current = S.rooms.find((r) => r.id === S.room?.id);
  if (S.room && current) {
    S.room = current;
    renderRooms(); renderHeader(); renderSettings();
  } else {
    const saved = Number(localStorage.getItem('room'));
    await openRoom((S.rooms.find((r) => r.id === saved) ?? S.rooms[0]).id);
  }
}

async function loadAdapters(force = false) {
  S.adapters = await api('GET', `/adapters${force ? '?force' : ''}`);
  renderMembers(); renderUsage();
}

const handlers = {
  rooms: loadRooms,
  adapters: () => loadAdapters(),
  members: async (e) => {
    if (e.roomId !== S.room?.id) return;
    S.members = (await api('GET', `/rooms/${e.roomId}`)).members;
    renderMembers(); renderHeader();
  },
  message: (e) => {
    if (e.roomId === S.room?.id) {
      const stick = atBottom() || e.message.authorType === 'user';
      S.messages.push(e.message);
      if (e.message.authorType === 'ai') S.live = null;
      renderMessages();
      if (stick) toBottom();
    }
    const r = S.rooms.find((x) => x.id === e.roomId);
    if (r) { r.preview = `${e.message.authorName}：${e.message.text}`.slice(0, 80); renderRooms(); }
  },
  run: (e) => {
    if (e.roomId !== S.room?.id) return;
    const stick = atBottom();
    S.run = e.run; S.live = e.live;
    renderHeader(); renderMembers(); renderLive();
    if (stick) toBottom();
  },
  delta: (e) => {
    if (e.roomId !== S.room?.id || !S.live) return;
    const stick = atBottom();
    S.live.text += e.text;
    renderLive();
    if (stick) toBottom();
  },
  summary: (e) => { if (e.roomId === S.room?.id) { S.room.summary = e.summary; renderSettings(); } },
};

function connect() {
  const events = new EventSource('/api/events');
  let lost = false;
  events.onmessage = (m) => { const e = JSON.parse(m.data); attempt(handlers[e.type])(e); };
  events.onerror = () => { lost = true; $('run-status').textContent = '连接已断开，正在重连…'; };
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
let choice = 0;

function fit() { input.style.height = 'auto'; input.style.height = `${input.scrollHeight + 2}px`; }

function mentionQuery() {
  const m = input.value.slice(0, input.selectionStart).match(/@([^\s@]*)$/);
  return m && m[1];
}
function updateMenu() {
  const q = mentionQuery();
  const names = q == null ? [] : ['所有人', ...S.members.filter((m) => m.enabled).map((m) => m.name)].filter((n) => n.toLowerCase().includes(q.toLowerCase()) && n !== q);
  choice = Math.min(choice, Math.max(0, names.length - 1));
  menu.hidden = !names.length;
  menu.replaceChildren(...names.map((n, i) => {
    const li = el('li', { textContent: n, onmousedown: (e) => { e.preventDefault(); pick(n); } });
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', i === choice);
    return li;
  }));
}
function pick(name) {
  const end = input.selectionStart;
  const start = end - mentionQuery().length;
  input.setRangeText(`${name} `, start, end, 'end');
  choice = 0;
  updateMenu();
}

input.addEventListener('input', () => { choice = 0; fit(); updateMenu(); });
input.addEventListener('blur', () => { menu.hidden = true; });
input.addEventListener('keydown', (e) => {
  if (e.isComposing) return; // Enter confirms a Chinese input-method choice
  if (!menu.hidden) {
    const n = menu.children.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); choice = (choice + (e.key === 'ArrowDown' ? 1 : n - 1)) % n; return updateMenu(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return pick(menu.children[choice].textContent); }
    if (e.key === 'Escape') { menu.hidden = true; return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('composer').requestSubmit(); }
});
$('composer').addEventListener('submit', attempt(async (e) => {
  e.preventDefault();
  const text = input.value;
  if (!text.trim()) return;
  input.value = ''; fit();
  try { await api('POST', `/rooms/${S.room.id}/messages`, { text }); } catch (err) { input.value ||= text; fit(); throw err; }
}));

$('older').onclick = attempt(async () => {
  const roomId = S.room.id;
  const older = await api('GET', `/rooms/${roomId}/messages?before=${S.messages[0].id}`);
  if (S.room.id !== roomId) return;
  const s = $('scroller');
  const fromBottom = s.scrollHeight - s.scrollTop;
  S.more = older.length === 100;
  S.messages.unshift(...older);
  renderMessages();
  s.scrollTop = s.scrollHeight - fromBottom;
});

// ---- Dialogs and settings ----

for (const d of document.querySelectorAll('dialog')) d.querySelector('.cancel')?.addEventListener('click', () => d.close());

/** Opens a dialog; `save` runs on submit and its error is shown inside. */
function openForm(dialog, save) {
  const form = dialog.querySelector('form');
  const error = dialog.querySelector('.error');
  error.textContent = '';
  form.onsubmit = async (e) => {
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

function roomForm(title, name, save) {
  $('room-dialog-title').textContent = title;
  $('room-dialog-name').value = name;
  openForm($('room-dialog'), () => save($('room-dialog-name').value));
}
$('new-room').onclick = () => roomForm('新建聊天室', '', async (name) => { await openRoom((await api('POST', '/rooms', { name })).id); });
$('rename-room').onclick = () => roomForm('重命名聊天室', S.room.name, (name) => api('PATCH', `/rooms/${S.room.id}`, { name }));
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
    const body = { name: $('member-name').value, model: $('member-model').value, persona: $('member-persona').value };
    return m ? api('PATCH', `/members/${m.id}`, body) : api('POST', `/rooms/${S.room.id}/members`, { ...body, adapter: $('member-adapter').value });
  });
}
$('add-member').onclick = () => editMember(null);

const saveRoom = attempt((patch) => api('PATCH', `/rooms/${S.room.id}`, patch));
$('mode').onchange = (e) => saveRoom({ mode: e.target.value });
$('max-turns').onchange = async (e) => {
  const saved = await saveRoom({ maxTurns: Number(e.target.value) });
  e.target.value = (saved ?? S.room).maxTurns;
};
$('refresh').onclick = attempt(() => loadAdapters(true));
$('toggle-side').onclick = () => $('side').classList.toggle('open');
$('toggle-rooms').onclick = () => $('rooms').classList.toggle('open');

attempt(async () => {
  S.adapters = await api('GET', '/adapters');
  await loadRooms();
  connect();
  input.focus();
})();
