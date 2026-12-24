import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAdapters } from './adapters/index.js';
import { Engine } from './engine.js';
import { FileError, MAX_FILE_BYTES, readUpload } from './files.js';
import { keepBackups, places } from './backup.js';
import { Store } from './store.js';
import { RESERVED } from './talk.js';
import { WorkError, findFile, makeFolder, readDiff } from './work.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/markdown.js': ['markdown.js', 'text/javascript'],
  '/faces.js': ['faces.js', 'text/javascript'],
  '/voice.js': ['voice.js', 'text/javascript'],
  '/theme.js': ['theme.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};

// Files the AIs made. They are shown in a frame that is cut off from this app and
// from the network, because a page an AI wrote can contain any script.
const SHOWN = {
  '.html': 'text/html', '.htm': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/plain',
};
const SHOWN_POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; form-action 'none'; frame-ancestors 'self'";
// What a double click opens to look at, never something that runs.
const OPENED = /\.(html?|svg|png|jpe?g|gif|webp|pdf|txt|md|csv|json|docx|xlsx|pptx|mp3|wav|mp4)$/i;

// One of each company: they differ in what they are good at and what they miss.
// Who does what is decided per task, by the AIs.
const NEW_ROOM = [
  { name: 'Claude', adapter: 'claude-code', model: 'sonnet' },
  { name: 'GPT', adapter: 'codex-cli', model: 'default' },
  { name: 'Gemini', adapter: 'gemini', model: 'gemini-helium' },
];

const WORK_TURNS = 8;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (message) => { throw new HttpError(400, message); };

function text(value, label, max, { required = true } = {}) {
  if (typeof value !== 'string') bad(`${label}格式不对`);
  const t = value.trim();
  if (required && !t) bad(`${label}不能为空`);
  if (t.length > max) bad(`${label}不能超过 ${max} 字`);
  return t;
}

export function createApp({ store, adapters, copies = null, workBase = null, backups = null }) {
  const clients = new Set();
  const emit = (event) => { for (const c of clients) c.write(`data: ${JSON.stringify(event)}\n\n`); };
  const hookUrl = (token) => `http://127.0.0.1:${server.address().port}/api/permission/${token}`;
  const engine = new Engine({ store, adapters, emit, copies, hookUrl });
  engine.restore();

  const needRoom = (id) => store.room(Number(id)) ?? (() => { throw new HttpError(404, '聊天室不存在'); })();
  const needChanges = (id) => { const m = store.message(Number(id)); return m?.changes ? m : (() => { throw new HttpError(404, '没有这次改动'); })(); };
  const needMember = (id) => store.member(Number(id)) ?? (() => { throw new HttpError(404, '成员不存在'); })();

  function memberName(value, roomId, exceptId) {
    const name = text(value, '名字', 20);
    if (/[\s@]/.test(name)) bad('名字不能包含空格或 @');
    if (['用户', '系统', '所有人', 'all', ...RESERVED].includes(name)) bad('这个名字已被系统使用');
    if (store.members(roomId).some((m) => m.name === name && m.id !== exceptId)) bad('这个聊天室里已有同名成员');
    return name;
  }
  function memberModel(adapterId, value) {
    const models = adapters.get(adapterId).models;
    if (value === undefined || value === '') return models[0].id;
    return models.some((m) => m.id === value) ? value : bad('不支持这个模型');
  }

  async function adapterList(force) {
    return Promise.all([...adapters.values()].map(async (a) => ({
      id: a.id, label: a.label, company: a.company, models: a.models, web: !!a.web, work: !!a.work, canLogin: !!a.login, status: await a.status(force),
    })));
  }
  const connected = async (id) => adapters.has(id) && !(await adapters.get(id).status()).needsKey;
  const roomsChanged = () => emit({ type: 'rooms' });
  const membersChanged = (roomId) => emit({ type: 'members', roomId });

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ app: 'ai-boardroom', backup: backups && { dir: backups.dir, at: backups.at, error: backups.error } })],
    ['GET', /^\/api\/rooms$/, () => store.rooms()],
    ['GET', /^\/api\/about$/, () => ({ text: store.setting('about') })],
    ['POST', /^\/api\/about$/, (_, body) => { store.setSetting('about', text(body.text, '介绍', 800, { required: false })); }],
    ['GET', /^\/api\/adapters$/, (_, __, query) => adapterList(query.has('force'))],
    ['POST', /^\/api\/adapters\/([\w-]+)\/login$/, async ([id]) => {
      const a = adapters.get(id);
      if (!a?.login) bad('这个成员不支持登录');
      await a.login();
      emit({ type: 'adapters' });
    }],
    ['POST', /^\/api\/adapters\/([\w-]+)\/key$/, async ([id], body) => {
      const a = adapters.get(id);
      if (!a?.setKey) bad('这个成员不需要 key');
      const key = text(body.key, 'key', 300);
      if (!/^[\x21-\x7e]+$/.test(key)) bad('key 里有空格或中文，请重新复制');
      await a.setKey(key);
      emit({ type: 'adapters' });
    }],

    ['POST', /^\/api\/rooms$/, async (_, body) => {
      // Without a name, the room is named after its first message.
      const room = body.name ? store.createRoom(text(body.name, '聊天室名称', 40)) : store.createRoom('新聊天室', true);
      for (const m of NEW_ROOM) if (await connected(m.adapter)) store.addMember(room.id, m);
      roomsChanged();
      return room;
    }],
    ['GET', /^\/api\/rooms\/(\d+)$/, ([id]) => {
      const room = needRoom(id);
      return { room, members: store.members(room.id), messages: store.messages(room.id), ...engine.snapshot(room.id) };
    }],
    ['PATCH', /^\/api\/rooms\/(\d+)$/, ([id], body) => {
      const room = needRoom(id);
      const patch = {};
      if (body.name !== undefined) Object.assign(patch, { name: text(body.name, '聊天室名称', 40), autoName: false });
      if (body.mode !== undefined) patch.mode = ['manual', 'auto'].includes(body.mode) ? body.mode : bad('讨论模式不对');
      if (body.maxTurns !== undefined) {
        patch.maxTurns = Number.isInteger(body.maxTurns) && body.maxTurns >= 1 && body.maxTurns <= 20 ? body.maxTurns : bad('发言次数要在 1 到 20 之间');
      }
      if (body.web !== undefined) patch.web = !!body.web;
      if (body.work !== undefined) {
        patch.work = !!body.work;
        if (patch.work && !workBase) bad('这里不能使用工作文件夹');
        if (patch.work) patch.workDir = room.workDir || makeFolder(workBase, room);
        // Making, checking, putting right and checking again needs more than a talk does.
        if (patch.work && !room.work) patch.maxTurns = Math.max(room.maxTurns, WORK_TURNS);
      }
      const updated = store.updateRoom(room.id, patch);
      roomsChanged();
      return updated;
    }],
    ['DELETE', /^\/api\/rooms\/(\d+)$/, async ([id]) => {
      const room = needRoom(id);
      await engine.stop(room.id);
      store.deleteRoom(room.id); // the work folder stays, it is the user's
      if (copies) rmSync(path.join(copies, String(room.id)), { recursive: true, force: true });
      roomsChanged();
    }],

    ['GET', /^\/api\/rooms\/(\d+)\/messages$/, ([id], _, query) =>
      store.messages(needRoom(id).id, { before: Number(query.get('before')) || undefined })],
    ['POST', /^\/api\/rooms\/(\d+)\/messages$/, ([id], body) => {
      const room = needRoom(id);
      const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(Number) : [];
      if (fileIds.length > 10) bad('一次最多发 10 个文件');
      engine.userMessage(room.id, text(body.text, '消息', 20000), fileIds);
      roomsChanged();
    }],
    ['DELETE', /^\/api\/files\/(\d+)$/, ([id]) => {
      if (!store.unsentFile(Number(id))) throw new HttpError(404, '文件不存在或已经发送');
      store.deleteFile(Number(id));
    }],
    ['POST', /^\/api\/rooms\/(\d+)\/(task|discuss|goOn|everyone|check|pause|resume|stop)$/, ([id, action]) => { engine[action](needRoom(id).id); }],

    // Claude Code asks here for a permission. The token is known only to the turn that is running.
    ['POST', /^\/api\/permission\/([\w-]+)$/, async ([token], body) => {
      const yes = await engine.permission(token, body);
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: yes ? { behavior: 'allow' } : { behavior: 'deny', message: '用户没有同意。不要换别的办法做同一件事。' } } };
    }],
    ['POST', /^\/api\/rooms\/(\d+)\/answer$/, ([id], body) => { engine.answer(needRoom(id).id, body.id, body.allow); }],
    ['POST', /^\/api\/rooms\/(\d+)\/open-folder$/, ([id]) => {
      const { workDir } = needRoom(id);
      if (!workDir) bad('这个聊天室还没有工作文件夹');
      mkdirSync(workDir, { recursive: true });
      spawn('explorer.exe', [workDir], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    }],
    ['POST', /^\/api\/rooms\/(\d+)\/open-file$/, ([id], body) => {
      const file = findFile(needRoom(id).workDir, text(body.path, '文件名', 500));
      if (!file) throw new HttpError(404, '这个文件已经不在了');
      if (!OPENED.test(file)) bad('这种文件不能从这里打开，请到工作文件夹里看');
      spawn('explorer.exe', [file], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    }],
    ['GET', /^\/api\/messages\/(\d+)\/diff$/, ([id], _, query) => {
      const m = needChanges(id);
      return { lines: readDiff(engine.copyOf(m), query.get('path') ?? '') };
    }],
    ['POST', /^\/api\/messages\/(\d+)\/undo$/, ([id]) => {
      const m = needChanges(id);
      if (m.changes.undone) bad('已经撤销过了');
      if (engine.snapshot(m.roomId).live) bad('有 AI 正在做事，请先暂停再撤销');
      engine.undo(m);
      emit({ type: 'changes', roomId: m.roomId, id: m.id });
    }],

    ['POST', /^\/api\/rooms\/(\d+)\/members$/, ([id], body) => {
      const room = needRoom(id);
      if (!adapters.has(body.adapter)) bad('未知的 AI 类型');
      const member = store.addMember(room.id, {
        name: memberName(body.name, room.id),
        adapter: body.adapter,
        model: memberModel(body.adapter, body.model),
      });
      membersChanged(room.id);
      return member;
    }],
    ['POST', /^\/api\/rooms\/(\d+)\/members\/order$/, ([id], body) => {
      const room = needRoom(id);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const now = store.members(room.id).map((m) => m.id);
      if (ids.length !== now.length || !now.every((x) => ids.includes(x))) bad('成员有变动，请再拖一次');
      store.orderMembers(ids);
      membersChanged(room.id);
    }],
    ['PATCH', /^\/api\/members\/(\d+)$/, ([id], body) => {
      const m = needMember(id);
      const patch = {};
      if (body.name !== undefined) patch.name = memberName(body.name, m.roomId, m.id);
      if (body.model !== undefined) patch.model = memberModel(m.adapter, body.model);
      if (body.enabled !== undefined) patch.enabled = !!body.enabled;
      const updated = store.updateMember(m.id, patch);
      if (m.enabled && !updated.enabled) engine.leave(m.roomId, m.id);
      membersChanged(m.roomId);
      return updated;
    }],
    ['DELETE', /^\/api\/members\/(\d+)$/, ([id]) => {
      const m = needMember(id);
      store.deleteMember(m.id);
      engine.leave(m.roomId, m.id);
      membersChanged(m.roomId);
    }],
    ['POST', /^\/api\/members\/(\d+)\/replace$/, ([id], body) => {
      const m = needMember(id);
      if (!adapters.has(body.adapter)) bad('未知的 AI 类型');
      const added = store.replaceMember(m.id, {
        name: memberName(body.name, m.roomId, m.id), adapter: body.adapter, model: memberModel(body.adapter, body.model),
      });
      engine.leave(m.roomId, m.id, added.id);
      membersChanged(m.roomId);
      return added;
    }],
    ['POST', /^\/api\/members\/(\d+)\/speak$/, ([id]) => {
      const m = needMember(id);
      if (!m.enabled) bad('这个成员已停用');
      engine.speak(m.roomId, m.id);
    }],
  ];

  async function readBytes(req, max, tooLarge) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > max) throw new HttpError(413, tooLarge);
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }
  async function readBody(req) {
    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, '只接受 JSON');
    const bytes = await readBytes(req, /^\/api\/permission\//.test(req.url) ? 20_000_000 : 200_000, '内容太大');
    let body;
    try { body = JSON.parse(bytes.toString('utf8') || '{}'); } catch { bad('JSON 格式不对'); }
    return body && typeof body === 'object' ? body : bad('JSON 格式不对');
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Only this computer's own page may call the server. This stops other
      // websites from using it through the browser.
      const host = req.headers.host ?? '';
      const { origin } = req.headers;
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || (origin && origin !== `http://${host}`)) throw new HttpError(403, '禁止访问');

      const url = new URL(req.url, `http://${host}`);
      if (req.method === 'GET' && ASSETS[url.pathname]) {
        const [file, type] = ASSETS[url.pathname];
        res.writeHead(200, {
          'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache',
          'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        });
        return res.end(await readFile(path.join(ROOT, 'public', file)));
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(':\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      const made = req.method === 'GET' && url.pathname.match(/^\/made\/(\d+)\/(.+)$/);
      if (made) {
        let rel;
        try { rel = decodeURIComponent(made[2]); } catch { bad('地址不对'); }
        const file = findFile(needRoom(made[1]).workDir, rel);
        const type = file && SHOWN[path.extname(file).toLowerCase()];
        if (!type) throw new HttpError(404, '没有这个文件');
        res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': SHOWN_POLICY });
        return res.end(await readFile(file));
      }
      const upload = req.method === 'POST' && url.pathname.match(/^\/api\/rooms\/(\d+)\/files$/);
      if (upload) {
        // Not a type a plain web form can send, so other sites can't post here.
        if (req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, '上传格式不对');
        const room = needRoom(upload[1]);
        const bytes = await readBytes(req, MAX_FILE_BYTES, '文件不能超过 10 MB');
        const file = store.addFile(room.id, readUpload(url.searchParams.get('name') ?? '', bytes));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(file));
      }
      for (const [method, pattern, handler] of routes) {
        const match = req.method === method && url.pathname.match(pattern);
        if (!match) continue;
        const body = method === 'GET' ? null : await readBody(req);
        const result = await handler(match.slice(1), body, url.searchParams);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(result ?? { ok: true }));
      }
      throw new HttpError(404, '没有这个地址');
    } catch (e) {
      const known = e instanceof HttpError || e instanceof FileError || e instanceof WorkError || e.code === 'offline';
      if (!known) console.error(e);
      res.writeHead(e.status ?? (known ? 400 : 500), { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: known ? e.message : '内部错误，请查看运行窗口' }));
    }
  });
  server.on('close', () => { for (const c of clients) c.end(); });
  return { server, engine };
}

/** Opens the app in its own Edge window, or in the default browser. */
function openBrowser(url) {
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .map((dir) => dir && path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find((f) => f && existsSync(f));
  spawn(edge ?? 'explorer.exe', [edge ? `--app=${url}` : url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.BOARDROOM_PORT) || 4317;
  const { dataDir, backupDir } = places();
  const open = process.argv.includes('--open');
  const url = `http://127.0.0.1:${port}/`;
  const cwd = path.join(dataDir, 'cli-workdir'); // an empty folder for the CLIs to run in
  mkdirSync(cwd, { recursive: true });

  const store = new Store(path.join(dataDir, 'boardroom.db'));
  store.deleteUnsentFiles();
  const { server } = createApp({
    store, backups: process.env.BOARDROOM_BACKUP ? keepBackups(store.db, backupDir) : null, // off unless a folder is given
    adapters: createAdapters({ cwd, dataDir }),
    copies: path.join(dataDir, 'undo'), workBase: process.env.BOARDROOM_WORK || path.join(homedir(), 'AI Boardroom'),
  });
  server.on('error', async (e) => {
    if (e.code === 'EADDRINUSE') {
      const running = await fetch(`${url}api/health`).then((r) => r.json()).catch(() => null);
      if (running?.app === 'ai-boardroom') {
        console.log(`AI Boardroom 已经在运行：${url}`);
        if (open) openBrowser(url);
        process.exit(0);
      }
      console.error(`端口 ${port} 被其他程序占用。`);
    } else console.error(e);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`AI Boardroom 已启动：${url}\n关闭这个窗口就会停止运行。`);
    if (open) openBrowser(url);
  });
}
