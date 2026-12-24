// The folder a room's members may work in: copies for undo, and what changed.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const SKIP = new Set(['node_modules', '.git', '.venv', '__pycache__']); // can be made again, too big to copy
const MAX_FILES = 3000;
const MAX_BYTES = 200_000_000;
const KEEP_COPIES = 30;
const MAX_DIFF_LINES = 1500;

export class WorkError extends Error {}

/** Makes the folder for a room and returns its path. */
export function makeFolder(base, room) {
  const name = room.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30).replace(/[. ]+$/, '');
  // A deleted room leaves its files, and its number is used again: never start in somebody else's files.
  const first = path.join(base, `${room.id} ${name || '聊天室'}`);
  let dir = first;
  for (let i = 2; existsSync(dir) && readdirSync(dir).length; i++) dir = `${first} (${i})`;
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** An unused folder takes the name the room got since. Returns its path. */
export function renameFolder(dir, room) {
  try {
    if (readdirSync(dir).length) return dir;
    const next = makeFolder(path.dirname(dir), room);
    if (next !== dir) rmdirSync(dir); // only works on an empty folder
    return next;
  } catch { return dir; }
}

/** Relative paths of the files in `dir`. Links are not followed. */
export function listFiles(dir) {
  const found = [];
  let bytes = 0;
  const walk = (rel) => {
    for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const at = path.join(rel, e.name);
      if (e.isDirectory() && !SKIP.has(e.name)) walk(at);
      else if (e.isFile()) {
        found.push(at);
        bytes += statSync(path.join(dir, at)).size;
        if (found.length > MAX_FILES || bytes > MAX_BYTES) throw new WorkError('工作文件夹太大，没办法保证能撤销。请移走一些文件再试');
      }
    }
  };
  if (existsSync(dir)) walk('');
  return found.sort();
}

/** The real path of a file in the folder, or null. Nothing outside it is given out, also not through a link. */
export function findFile(dir, rel) {
  try {
    const base = realpathSync(dir);
    const file = realpathSync(path.join(base, rel));
    return file.startsWith(base + path.sep) && statSync(file).isFile() ? file : null;
  } catch { return null; }
}

const hash = (file) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);
const textOf = (file) => {
  if (!existsSync(file)) return '';
  const data = readFileSync(file);
  return data.includes(0) ? null : data.toString('utf8');
};

/** Copies the folder to `copy`, so the next turn can be undone. */
export function keepCopy(dir, copy) {
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(copy, 'files'), { recursive: true });
  for (const rel of listFiles(dir)) {
    const to = path.join(copy, 'files', rel);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(path.join(dir, rel), to);
  }
  const all = path.dirname(copy);
  for (const old of readdirSync(all).sort((a, b) => a - b).slice(0, -KEEP_COPIES)) rmSync(path.join(all, old), { recursive: true, force: true });
}

/** What changed since the copy: [{ path, kind, added, removed, after }], or null. */
export function changesSince(dir, copy) {
  const before = path.join(copy, 'files');
  const diffs = {};
  const files = [];
  for (const rel of new Set([...listFiles(before), ...listFiles(dir)])) {
    const [a, b] = [path.join(before, rel), path.join(dir, rel)];
    const after = hash(b);
    if (hash(a) === after) continue;
    const [old, now] = [textOf(a), textOf(b)];
    const diff = old === null || now === null ? null : diffLines(old, now);
    diffs[rel] = diff;
    files.push({
      path: rel, kind: !existsSync(a) ? 'new' : after ? 'changed' : 'deleted', after,
      added: diff?.filter(([k]) => k === '+').length ?? null, removed: diff?.filter(([k]) => k === '-').length ?? null,
    });
  }
  if (!files.length) { rmSync(copy, { recursive: true, force: true }); return null; }
  writeFileSync(path.join(copy, 'diff.json'), JSON.stringify(diffs));
  return files;
}

export function readDiff(copy, rel) {
  const file = path.join(copy, 'diff.json');
  if (!existsSync(file)) throw new WorkError('这次改动太久了，已经没有记录');
  return JSON.parse(readFileSync(file, 'utf8'))[rel] ?? null;
}

/** Puts the files back. Refuses if one was changed again, so nothing newer is lost. */
export function undo(dir, copy, files) {
  if (!existsSync(copy)) throw new WorkError('这次改动太久了，已经不能撤销');
  const newer = files.filter((f) => hash(path.join(dir, f.path)) !== f.after);
  if (newer.length) throw new WorkError(`这些文件后来又改过，请先撤销较新的改动：${newer.map((f) => f.path).join('、')}`);
  for (const f of files) {
    const target = path.join(dir, f.path);
    if (f.kind === 'new') rmSync(target, { force: true });
    else {
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.join(copy, 'files', f.path), target);
    }
  }
}

/** [[' ' | '+' | '-' | '…', line]], with three lines around each change. */
export function diffLines(before, after) {
  const split = (t) => (t ? t.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : []);
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  const middle = [];
  if (x.length > MAX_DIFF_LINES || y.length > MAX_DIFF_LINES) middle.push(...x.map((l) => ['-', l]), ...y.map((l) => ['+', l]));
  else {
    // Longest common subsequence
    const w = y.length + 1;
    const len = new Uint16Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) len[i * w + j] = x[i] === y[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { middle.push([' ', x[i]]); i++; j++; }
      else if (j >= y.length || (i < x.length && len[(i + 1) * w + j] >= len[i * w + j + 1])) middle.push(['-', x[i++]]);
      else middle.push(['+', y[j++]]);
    }
  }
  const all = [...a.slice(0, start).map((l) => [' ', l]), ...middle, ...(end ? a.slice(-end) : []).map((l) => [' ', l])];
  const near = new Set();
  all.forEach(([k], i) => { if (k !== ' ') for (let d = -3; d <= 3; d++) near.add(i + d); });
  const out = [];
  all.forEach((line, i) => { if (near.has(i)) out.push(line); else if (out.at(-1)?.[0] !== '…') out.push(['…', '']); });
  return out;
}

/** What a member that can't open files itself is shown: names, and the text of `paths`. */
export function describeFolder(dir, paths = [], limit = 30_000) {
  const files = listFiles(dir);
  let left = limit;
  const shown = [];
  for (const rel of paths) {
    const text = textOf(path.join(dir, rel));
    if (!text || text.length > left) continue;
    left -= text.length;
    shown.push({ name: rel, text });
  }
  return { files: files.slice(0, 100), more: Math.max(0, files.length - 100), shown, hidden: paths.filter((p) => files.includes(p) && !shown.some((f) => f.name === p)) };
}

/** A permission the CLI asks for, in words the user can judge. The detail is never shortened. */
export function describeRequest({ tool_name: tool, tool_input: input = {} }) {
  if (tool === 'PowerShell' || tool === 'Bash') return { title: '想在你的电脑上运行这条命令', detail: String(input.command ?? ''), note: String(input.description ?? '') };
  if (tool === 'Write' || tool === 'Edit') return { title: '想改动工作文件夹外面的文件，或受保护的文件', detail: String(input.file_path ?? ''), note: '' };
  if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') return { title: '想查看工作文件夹外面的内容', detail: [input.file_path, input.path, input.pattern].filter(Boolean).join('\n'), note: '' };
  if (tool === 'WebFetch') return { title: '想打开这个网页', detail: String(input.url ?? ''), note: '' };
  return { title: `想使用 ${tool}`, detail: JSON.stringify(input, null, 1), note: '' };
}
