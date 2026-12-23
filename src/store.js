import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'auto',
  max_turns INTEGER NOT NULL DEFAULT 3,
  summary TEXT NOT NULL DEFAULT '',
  summary_upto INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  adapter TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  persona TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  UNIQUE (room_id, name)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL,
  author_name TEXT NOT NULL,
  member_id INTEGER,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'done',
  tokens_in INTEGER,
  tokens_out INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  text TEXT,
  data BLOB
);
CREATE INDEX IF NOT EXISTS files_by_room ON files (room_id);
CREATE INDEX IF NOT EXISTS messages_by_room ON messages (room_id, id);
`;

// Columns added after the first version, for databases made before them.
const ADDED = [
  ['rooms', 'auto_name', 'INTEGER NOT NULL DEFAULT 0'], // named after the first message
  ['rooms', 'talk_turns', 'INTEGER NOT NULL DEFAULT 10'], // the cap in free talk
  ['rooms', 'web', 'INTEGER NOT NULL DEFAULT 1'], // members may look things up online
  ['rooms', 'work', 'INTEGER NOT NULL DEFAULT 0'], // members may work in work_dir
  ['rooms', 'work_dir', "TEXT NOT NULL DEFAULT ''"],
  ['members', 'position', 'INTEGER NOT NULL DEFAULT 0'], // the order the user put them in
  ['messages', 'changes', 'TEXT'], // JSON { copy, files, undone }, what the turn changed in work_dir
  ['rooms', 'run', 'TEXT'], // JSON, the work in progress, so a restart doesn't lose it
  ['messages', 'model', "TEXT NOT NULL DEFAULT ''"], // label of the model that wrote it
  ['messages', 'plan', 'TEXT'], // JSON, on the message that split the work
  ['messages', 'kind', "TEXT NOT NULL DEFAULT ''"], // '', 'conclusion' or 'error'
];

const toRoom = (r) => r && {
  id: r.id, name: r.name, mode: r.mode, maxTurns: r.max_turns, talkTurns: r.talk_turns, web: !!r.web, work: !!r.work, workDir: r.work_dir, autoName: !!r.auto_name,
  summary: r.summary, summaryUpto: r.summary_upto, updatedAt: r.updated_at,
};
const toMember = (m) => m && {
  id: m.id, roomId: m.room_id, name: m.name, adapter: m.adapter,
  model: m.model, enabled: !!m.enabled,
};
const toMessage = (m) => m && {
  id: m.id, roomId: m.room_id, authorType: m.author_type, authorName: m.author_name,
  memberId: m.member_id, text: m.text, status: m.status, kind: m.kind, model: m.model, plan: m.plan ? JSON.parse(m.plan) : null,
  changes: m.changes ? JSON.parse(m.changes) : null,
  tokensIn: m.tokens_in, tokensOut: m.tokens_out, createdAt: m.created_at,
};

/** One line of plain text for the room list. */
export const previewOf = (m) => `${m.authorName}：${m.text}`.replace(/[*`#>|]+/g, '').replace(/\s+/g, ' ').slice(0, 80);

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
    for (const [table, column, type] of ADDED) {
      const known = this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
      if (!known) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  close() { this.db.close(); }

  // Rooms
  rooms() {
    return this.db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC, id DESC').all().map((r) => {
      const last = this.db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1').get(r.id);
      return { ...toRoom(r), members: this.members(r.id).filter((m) => m.enabled).map(({ id, name, adapter }) => ({ id, name, adapter })), preview: last ? previewOf(toMessage(last)) : '' };
    });
  }

  room(id) { return toRoom(this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id)); }

  createRoom(name, autoName = false) {
    const now = Date.now();
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO rooms (name, mode, auto_name, created_at, updated_at) VALUES (?, 'auto', ?, ?, ?)`).run(name, autoName ? 1 : 0, now, now);
    return this.room(lastInsertRowid);
  }

  updateRoom(id, patch) {
    const r = { ...this.room(id), ...patch };
    this.db.prepare('UPDATE rooms SET name = ?, mode = ?, max_turns = ?, talk_turns = ?, web = ?, work = ?, work_dir = ?, auto_name = ? WHERE id = ?').run(r.name, r.mode, r.maxTurns, r.talkTurns, r.web ? 1 : 0, r.work ? 1 : 0, r.workDir, r.autoName ? 1 : 0, id);
    return this.room(id);
  }

  setSummary(id, summary, upto) {
    this.db.prepare('UPDATE rooms SET summary = ?, summary_upto = ? WHERE id = ?').run(summary, upto, id);
  }

  setRun(id, run) { this.db.prepare('UPDATE rooms SET run = ? WHERE id = ?').run(run && JSON.stringify(run), id); }

  /** Work that was going on when the app was last closed: [{ roomId, run }]. */
  unfinishedRuns() {
    return this.db.prepare('SELECT id, run FROM rooms WHERE run IS NOT NULL').all().map((r) => ({ roomId: r.id, run: JSON.parse(r.run) }));
  }

  deleteRoom(id) { this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id); }

  // Members
  members(roomId) { return this.db.prepare('SELECT * FROM members WHERE room_id = ? ORDER BY position, id').all(roomId).map(toMember); }

  member(id) { return toMember(this.db.prepare('SELECT * FROM members WHERE id = ?').get(id)); }

  addMember(roomId, { name, adapter, model = '' }) {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO members (room_id, name, adapter, model, position)
      VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) FROM members WHERE room_id = ?))`)
      .run(roomId, name, adapter, model, roomId);
    return this.member(lastInsertRowid);
  }

  updateMember(id, patch) {
    const m = { ...this.member(id), ...patch };
    this.db.prepare('UPDATE members SET name = ?, model = ?, enabled = ? WHERE id = ?')
      .run(m.name, m.model, m.enabled ? 1 : 0, id);
    return this.member(id);
  }

  orderMembers(ids) {
    const set = this.db.prepare('UPDATE members SET position = ? WHERE id = ?');
    ids.forEach((id, i) => set.run(i, id));
  }

  deleteMember(id) { this.db.prepare('DELETE FROM members WHERE id = ?').run(id); }

  // Messages
  addMessage(roomId, { authorType, authorName, memberId = null, text, status = 'done', kind = '', model = '', plan = null, changes = null, tokensIn = null, tokensOut = null }, fileIds = []) {
    const now = Date.now();
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO messages
      (room_id, author_type, author_name, member_id, text, status, kind, model, plan, changes, tokens_in, tokens_out, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(roomId, authorType, authorName, memberId, text, status, kind, model, plan && JSON.stringify(plan), changes && JSON.stringify(changes), tokensIn, tokensOut, now);
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
    const claim = this.db.prepare('UPDATE files SET message_id = ? WHERE id = ? AND room_id = ? AND message_id IS NULL');
    for (const id of fileIds) claim.run(lastInsertRowid, id, roomId);
    return this.#withFiles(roomId, [toMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(lastInsertRowid))])[0];
  }

  // Files. One is on its own until the message it was picked for is sent.
  addFile(roomId, { name, mime, text = null, data = null }) {
    const size = data?.length ?? Buffer.byteLength(text);
    const { lastInsertRowid } = this.db.prepare('INSERT INTO files (room_id, name, mime, size, text, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(roomId, name, mime, size, text, data);
    return { id: Number(lastInsertRowid), name, mime, size };
  }

  /** Files that were sent in the room, with their content, oldest first. */
  files(roomId) {
    return this.db.prepare('SELECT * FROM files WHERE room_id = ? AND message_id IS NOT NULL ORDER BY id').all(roomId)
      .map((f) => ({ id: f.id, messageId: f.message_id, name: f.name, mime: f.mime, text: f.text, data: f.data && Buffer.from(f.data) }));
  }

  unsentFile(id) { return this.db.prepare('SELECT id, room_id AS roomId FROM files WHERE id = ? AND message_id IS NULL').get(id); }

  deleteFile(id) { this.db.prepare('DELETE FROM files WHERE id = ?').run(id); }

  deleteUnsentFiles() { this.db.exec('DELETE FROM files WHERE message_id IS NULL'); }

  #withFiles(roomId, messages) {
    const files = this.db.prepare('SELECT id, message_id, name, mime, size FROM files WHERE room_id = ? AND message_id IS NOT NULL ORDER BY id').all(roomId);
    return messages.map((m) => ({ ...m, files: files.filter((f) => f.message_id === m.id).map(({ message_id, ...f }) => f) }));
  }

  message(id) { return toMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id)); }

  setChanges(id, changes) { this.db.prepare('UPDATE messages SET changes = ? WHERE id = ?').run(JSON.stringify(changes), id); }

  deleteMessage(id) { this.db.prepare('DELETE FROM messages WHERE id = ?').run(id); }

  /** The latest `limit` messages before id `before`, oldest first. */
  messages(roomId, { before = Number.MAX_SAFE_INTEGER, limit = 100 } = {}) {
    return this.#withFiles(roomId, this.db.prepare('SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
      .all(roomId, before, limit).map(toMessage).reverse());
  }

  /** Finished user and AI messages that the summary does not cover yet. */
  contextMessages(roomId, afterId) {
    return this.#withFiles(roomId, this.db.prepare(`SELECT * FROM messages WHERE room_id = ? AND id > ?
      AND author_type IN ('user', 'ai') AND status = 'done' ORDER BY id`).all(roomId, afterId).map(toMessage));
  }
}
