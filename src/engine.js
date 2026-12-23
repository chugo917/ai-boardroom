import { AdapterError } from './adapters/base.js';
import { KEEP_RECENT, buildRequest, needsSummary, plainSummary, summaryRequest } from './context.js';

const EVERYONE = ['所有人', 'all'];

/** Members named with @ in `text`, in the order they are first named. */
export function findMentions(text, members) {
  if (EVERYONE.some((w) => text.includes(`@${w}`))) return [...members];
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const found = [];
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    const hit = byLength.find((m) => text.startsWith(m.name, i + 1)); // longest name wins
    if (hit && !found.includes(hit)) found.push(hit);
  }
  return found;
}

/**
 * Runs the discussions. Each room has at most one run:
 *   queue      member ids that must speak, or null for a free discussion
 *   single     one default member answers, when the user named nobody
 *   remaining  AI turns left
 */
export class Engine {
  constructor({ store, adapters, emit = () => {} }) {
    this.store = store;
    this.adapters = adapters;
    this.emit = emit;
    this.rooms = new Map();
  }

  #state(roomId) {
    if (!this.rooms.has(roomId)) this.rooms.set(roomId, { run: null, live: null, chain: Promise.resolve() });
    return this.rooms.get(roomId);
  }

  snapshot(roomId) {
    const { run, live } = this.#state(roomId);
    return {
      run: run && { paused: run.paused, remaining: run.remaining, total: run.total, spoken: run.spoken },
      live: live && { memberId: live.memberId, name: live.name, text: live.text, since: live.since, phase: live.text ? 'replying' : live.phase },
    };
  }

  #changed(roomId) { this.emit({ type: 'run', roomId, ...this.snapshot(roomId) }); }

  #post(roomId, message) {
    if (!this.store.room(roomId)) return; // deleted meanwhile
    const saved = this.store.addMessage(roomId, message);
    this.emit({ type: 'message', roomId, message: saved });
    return saved.id;
  }

  userMessage(roomId, text) {
    this.#post(roomId, { authorType: 'user', authorName: '用户', text });
    let room = this.store.room(roomId);
    if (room.autoName) {
      const name = text.replace(/@\S+/g, '').trim().split('\n')[0].slice(0, 40);
      if (name) room = this.store.updateRoom(roomId, { name, autoName: false });
    }
    const mentioned = findMentions(text, this.store.members(roomId).filter((m) => m.enabled));
    if (mentioned.length) this.#begin(roomId, mentioned.slice(0, room.maxTurns).map((m) => m.id));
    else if (room.mode === 'auto') this.#begin(roomId, null);
    else {
      // Manual mode: one AI answers, unless someone is still due to speak.
      const { run } = this.#state(roomId);
      if (!run || run.paused || run.remaining <= 1) this.#begin(roomId, null, { single: true });
    }
  }

  /** Starts a free discussion of up to maxTurns AI turns. */
  discuss(roomId) { this.#begin(roomId, null); }

  /** The host sums up now. Without a host, the last speaker's successor does. */
  conclude(roomId) { this.#begin(roomId, null, { single: true, conclude: true }); }

  speak(roomId, memberId) { this.#begin(roomId, [memberId]); }

  pause(roomId) {
    const s = this.#state(roomId);
    if (!s.run || s.run.paused) return;
    s.run.paused = true;
    s.live?.abort.abort();
    this.#changed(roomId);
  }

  resume(roomId) {
    const s = this.#state(roomId);
    if (!s.run?.paused) return;
    s.run.paused = false;
    this.#schedule(roomId, s.run);
  }

  /** Ends the run and stops the current speaker. */
  stop(roomId) {
    const s = this.#state(roomId);
    s.run = null;
    s.live?.abort.abort();
    this.#changed(roomId);
    return s.chain;
  }

  idle(roomId) { return this.#state(roomId).chain; }

  // A new run replaces the old one. The current speaker finishes first.
  #begin(roomId, queue, { single = false, conclude = false } = {}) {
    const total = single ? 1 : queue ? queue.length : this.store.room(roomId).maxTurns;
    const run = { queue, single, conclude, spoken: [], partialId: null, total, remaining: total, paused: false, lastSpeaker: null, skip: new Set() };
    this.#state(roomId).run = run;
    this.#schedule(roomId, run);
  }

  #schedule(roomId, run) {
    const s = this.#state(roomId);
    s.chain = s.chain.then(() => this.#loop(roomId, run)).catch((e) => console.error(e));
    this.#changed(roomId);
  }

  async #loop(roomId, run) {
    const s = this.#state(roomId);
    const active = () => s.run === run && !run.paused;
    while (active() && run.remaining > 0) {
      const member = await this.#next(roomId, run);
      if (!active()) return;
      if (!member) {
        this.#post(roomId, { authorType: 'system', authorName: '系统', text: await this.#whyNobody(roomId) });
        break;
      }
      const outcome = await this.#turn(roomId, run, member);
      if (outcome === 'aborted') return; // the turn is taken again after resume
      if (outcome === 'error') run.skip.add(member.id);
      if (run.queue) run.queue.shift();
      run.lastSpeaker = member.id;
      if (outcome === 'done') run.spoken.push(member.id);
      run.remaining--;
      this.#changed(roomId);
    }
    if (s.run === run && !run.paused) {
      s.run = null;
      this.#changed(roomId);
    }
  }

  async #whyNobody(roomId) {
    const members = this.store.members(roomId).filter((m) => m.enabled);
    if (!members.length) return '这个聊天室里没有参加讨论的 AI 成员，请在右侧添加或启用。';
    const states = await Promise.all(members.map((m) => this.adapters.get(m.adapter)?.status()));
    const reasons = new Set(states.filter((s) => s && s.state !== 'online').map((s) => s.detail));
    return `现在没有能发言的 AI${reasons.size ? `：${[...reasons].join('；')}` : ''}。`;
  }

  async #next(roomId, run) {
    const members = this.store.members(roomId).filter((m) => m.enabled);
    if (run.queue) {
      // Someone the user asked for by name gets a visible error if unavailable.
      while (run.queue.length) {
        const m = members.find((x) => x.id === run.queue[0]);
        if (m) return m;
        run.queue.shift();
        run.remaining--;
      }
      return null;
    }
    const ready = [];
    for (const m of members) {
      if (run.skip.has(m.id)) continue;
      const st = await this.adapters.get(m.adapter)?.status();
      if (st?.state === 'online') ready.push(m);
    }
    // The host stays out of the debate and speaks last.
    const host = ready.find((m) => m.host);
    const debaters = ready.filter((m) => !m.host);
    if (host && (run.conclude || (run.total > 1 && run.remaining === 1))) return host;
    if (run.single && !run.conclude) {
      // Prefer a real AI. If it is unavailable, choosing it shows the reason.
      const real = (m) => !this.adapters.get(m.adapter)?.scripted;
      return debaters.find(real) ?? ready.find(real) ?? members.find(real) ?? ready[0] ?? null;
    }
    const last = this.store.contextMessages(roomId, 0).at(-1);
    if (last?.authorType === 'ai') {
      const named = findMentions(last.text, debaters).find((m) => m.id !== last.memberId);
      if (named) return named;
    }
    // Otherwise take turns, carrying on from whoever spoke last.
    const lastId = run.lastSpeaker ?? last?.memberId ?? 0;
    const speakers = debaters.length ? debaters : ready;
    return speakers.find((m) => m.id > lastId) ?? speakers[0] ?? null;
  }

  async #turn(roomId, run, member) {
    const s = this.#state(roomId);
    const adapter = this.adapters.get(member.adapter);
    const live = { memberId: member.id, name: member.name, text: '', phase: 'thinking', since: Date.now(), abort: new AbortController() };
    const model = adapter?.models.find((m) => m.id === member.model)?.label?.replace(/（.*/, '') ?? '';
    s.live = live;
    if (run.partialId) { // the interrupted text is replaced by the new reply
      this.store.deleteMessage(run.partialId);
      this.emit({ type: 'removed', roomId, id: run.partialId });
      run.partialId = null;
    }
    this.#changed(roomId);
    const isFinal = member.host || run.conclude || (!run.queue && run.total > 1 && run.remaining === 1);
    try {
      if (!adapter) throw new AdapterError('offline', '未知的 AI 类型');
      await this.#compress(roomId, live);
      const room = this.store.room(roomId);
      if (!room) return 'aborted';
      const request = buildRequest({
        room, member,
        members: this.store.members(roomId),
        recent: this.store.contextMessages(roomId, room.summaryUpto),
        isFinal,
      });
      const reply = await adapter.generate({
        ...request, model: member.model, signal: live.abort.signal,
        onDelta: (t) => {
          const first = !live.text;
          live.text += t;
          if (first) this.#changed(roomId);
          else this.emit({ type: 'delta', roomId, memberId: member.id, text: t });
        },
      });
      if (!reply.text) throw new AdapterError('failed', '没有返回内容');
      s.live = null;
      this.#post(roomId, { authorType: 'ai', authorName: member.name, memberId: member.id, model, kind: isFinal ? 'conclusion' : '', ...reply });
      return 'done';
    } catch (e) {
      s.live = null;
      if (live.text.trim()) {
        run.partialId = this.#post(roomId, { authorType: 'ai', authorName: member.name, memberId: member.id, model, text: live.text, status: 'interrupted' });
      }
      if (e.code === 'aborted') return 'aborted';
      this.#post(roomId, { authorType: 'system', authorName: '系统', kind: 'error', memberId: member.id, text: `${member.name} 无法回复：${e.message}` });
      return 'error';
    } finally {
      s.live = null;
      this.#changed(roomId);
      this.emit({ type: 'adapters' });
    }
  }

  /** Folds older messages into the room summary once there are enough of them. */
  async #compress(roomId, live) {
    const room = this.store.room(roomId);
    if (!room) return;
    const messages = this.store.contextMessages(roomId, room.summaryUpto);
    if (!needsSummary(messages)) return;
    live.phase = 'summarizing';
    this.#changed(roomId);
    const old = messages.slice(0, -KEEP_RECENT);

    let writer = null;
    for (const m of this.store.members(roomId)) {
      const a = this.adapters.get(m.adapter);
      if (m.enabled && a?.summaryModel && (await a.status()).state === 'online') { writer = a; break; }
    }
    let summary;
    if (writer) {
      try {
        summary = (await writer.generate({ ...summaryRequest(room.summary, old), model: writer.summaryModel, signal: live.abort.signal })).text;
      } catch (e) {
        if (e.code === 'aborted') throw e;
        return; // try again next turn; nothing is lost
      }
    }
    summary ||= plainSummary(room.summary, old);
    this.store.setSummary(roomId, summary, old.at(-1).id);
    live.phase = 'thinking';
    this.emit({ type: 'summary', roomId, summary });
  }
}
