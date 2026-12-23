import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS rooms (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'manual',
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
CREATE INDEX IF NOT EXISTS messages_by_room ON messages (room_id, id);
`;

const toRoom = (r) => r && {
  id: r.id, name: r.name, mode: r.mode, maxTurns: r.max_turns,
  summary: r.summary, summaryUpto: r.summary_upto, updatedAt: r.updated_at,
};
const toMember = (m) => m && {
  id: m.id, roomId: m.room_id, name: m.name, adapter: m.adapter,
  model: m.model, persona: m.persona, enabled: !!m.enabled,
};
const toMessage = (m) => m && {
  id: m.id, roomId: m.room_id, authorType: m.author_type, authorName: m.author_name,
  memberId: m.member_id, text: m.text, status: m.status,
  tokensIn: m.tokens_in, tokensOut: m.tokens_out, createdAt: m.created_at,
};

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
  }

  close() { this.db.close(); }

  // Rooms
  rooms() {
    return this.db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC, id DESC').all().map((r) => {
      const last = this.db.prepare('SELECT author_name, text FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1').get(r.id);
      return { ...toRoom(r), preview: last ? `${last.author_name}：${last.text}`.replace(/\s+/g, ' ').slice(0, 80) : '' };
    });
  }

  room(id) { return toRoom(this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id)); }

  createRoom(name) {
    const now = Date.now();
    const { lastInsertRowid } = this.db.prepare('INSERT INTO rooms (name, created_at, updated_at) VALUES (?, ?, ?)').run(name, now, now);
    return this.room(lastInsertRowid);
  }

  updateRoom(id, patch) {
    const r = { ...this.room(id), ...patch };
    this.db.prepare('UPDATE rooms SET name = ?, mode = ?, max_turns = ? WHERE id = ?').run(r.name, r.mode, r.maxTurns, id);
    return this.room(id);
  }

  setSummary(id, summary, upto) {
    this.db.prepare('UPDATE rooms SET summary = ?, summary_upto = ? WHERE id = ?').run(summary, upto, id);
  }

  deleteRoom(id) { this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id); }

  // Members
  members(roomId) { return this.db.prepare('SELECT * FROM members WHERE room_id = ? ORDER BY id').all(roomId).map(toMember); }

  member(id) { return toMember(this.db.prepare('SELECT * FROM members WHERE id = ?').get(id)); }

  addMember(roomId, { name, adapter, model = '', persona = '' }) {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO members (room_id, name, adapter, model, persona) VALUES (?, ?, ?, ?, ?)')
      .run(roomId, name, adapter, model, persona);
    return this.member(lastInsertRowid);
  }

  updateMember(id, patch) {
    const m = { ...this.member(id), ...patch };
    this.db.prepare('UPDATE members SET name = ?, model = ?, persona = ?, enabled = ? WHERE id = ?')
      .run(m.name, m.model, m.persona, m.enabled ? 1 : 0, id);
    return this.member(id);
  }

  deleteMember(id) { this.db.prepare('DELETE FROM members WHERE id = ?').run(id); }

  // Messages
  addMessage(roomId, { authorType, authorName, memberId = null, text, status = 'done', tokensIn = null, tokensOut = null }) {
    const now = Date.now();
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO messages
      (room_id, author_type, author_name, member_id, text, status, tokens_in, tokens_out, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(roomId, authorType, authorName, memberId, text, status, tokensIn, tokensOut, now);
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
    return toMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(lastInsertRowid));
  }

  /** The latest `limit` messages before id `before`, oldest first. */
  messages(roomId, { before = Number.MAX_SAFE_INTEGER, limit = 100 } = {}) {
    return this.db.prepare('SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
      .all(roomId, before, limit).map(toMessage).reverse();
  }

  /** Finished user and AI messages that the summary does not cover yet. */
  contextMessages(roomId, afterId) {
    return this.db.prepare(`SELECT * FROM messages WHERE room_id = ? AND id > ?
      AND author_type IN ('user', 'ai') AND status = 'done' ORDER BY id`).all(roomId, afterId).map(toMessage);
  }
}
