import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync, backup } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DAYS = 14;
const HOUR = 3600_000;
const DAILY = /^聊天记录-\d{4}-\d\d-\d\d\.db$/;
const two = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** Where the data and the backups are. A separate data folder keeps its own backups. */
export function places(env = process.env) {
  const dataDir = env.BOARDROOM_DATA || path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'data');
  return { dataDir, backupDir: env.BOARDROOM_BACKUP || (env.BOARDROOM_DATA ? path.join(dataDir, 'backups') : path.join(homedir(), 'AI Boardroom 备份')) };
}

/** Throws unless the file is a whole chat database. Returns what is in it. */
export function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('备份文件已损坏');
    const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return { rooms: count('rooms'), messages: count('messages') };
  } finally { db.close(); }
}

/** Makes a backup one plain file, without the -wal and -shm files beside it. */
function single(file) {
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA journal_mode = DELETE'); } finally { db.close(); }
}

/** One file per day, brought up to date during the day; the last DAYS files are kept. */
export async function backUp(db, dir, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const part = path.join(dir, '正在备份.tmp');
  rmSync(part, { force: true });
  await backup(db, part);
  single(part);
  inspect(part);
  const file = path.join(dir, `聊天记录-${dayOf(now)}.db`);
  renameSync(part, file); // yesterday's and today's earlier copy stay good until here
  for (const old of readdirSync(dir).filter((f) => DAILY.test(f)).sort().slice(0, -DAYS)) rmSync(path.join(dir, old));
  return file;
}

/** Backs up now and every hour. `state` tells the page how it went. */
export function keepBackups(db, dir) {
  const state = { dir, at: null, error: '' };
  const run = async () => {
    try { await backUp(db, dir); Object.assign(state, { at: Date.now(), error: '' }); } catch (e) {
      console.error('备份失败', e);
      state.error = e.message;
    }
  };
  state.first = run();
  setInterval(run, HOUR).unref();
  return state;
}

/** Puts a backup in the place of the current chats, which are kept in a file of their own. */
export async function restore(file, { dataDir, backupDir }, now = new Date()) {
  inspect(file);
  const target = path.join(dataDir, 'boardroom.db');
  let kept = null;
  if (existsSync(target)) {
    mkdirSync(backupDir, { recursive: true });
    kept = path.join(backupDir, `恢复前-${dayOf(now)}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.db`);
    try {
      const db = new DatabaseSync(target);
      try { await backup(db, kept); } finally { db.close(); }
      single(kept);
    } catch { // damaged: keep the files as they are
      for (const end of ['', '-wal', '-shm']) if (existsSync(target + end)) copyFileSync(target + end, kept + end);
    }
  }
  mkdirSync(dataDir, { recursive: true });
  copyFileSync(file, `${target}.new`);
  for (const end of ['-wal', '-shm']) rmSync(target + end, { force: true });
  renameSync(`${target}.new`, target);
  return kept;
}

// node src/backup.js: asks which backup to restore.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const where = places();
  const port = Number(process.env.BOARDROOM_PORT) || 4317;
  let ask;
  try {
    if (await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false)) throw new Error('AI Boardroom 还在运行。请先关闭它的运行窗口，再来恢复。');
    const files = existsSync(where.backupDir) ? readdirSync(where.backupDir).filter((f) => f.endsWith('.db')) : [];
    if (!files.length) throw new Error(`没有找到备份：${where.backupDir}`);
    files.sort((a, b) => statSync(path.join(where.backupDir, b)).mtimeMs - statSync(path.join(where.backupDir, a)).mtimeMs);
    files.forEach((f, i) => {
      let what;
      try { const n = inspect(path.join(where.backupDir, f)); what = `${n.rooms} 个聊天室，${n.messages} 条消息`; } catch { what = '打不开'; }
      console.log(`${i + 1}. ${f}  （${what}）`);
    });
    ask = createInterface({ input: process.stdin, output: process.stdout });
    const choice = files[Number(await ask.question('\n要恢复哪一份？输入数字，直接回车取消：')) - 1];
    if (!choice) console.log('没有改动任何东西。');
    else {
      const kept = await restore(path.join(where.backupDir, choice), where);
      console.log(`已恢复 ${choice}。${kept ? `\n恢复前的聊天记录另存为：${kept}` : ''}\n现在可以重新打开 AI Boardroom。`);
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; } finally { ask?.close(); }
}
