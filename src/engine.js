import { AdapterError } from './adapters/base.js';
import { KEEP_RECENT, buildRequest, filesFor, needsSummary, plainSummary, summaryRequest } from './context.js';
import { PLAN_END, PLAN_START, parsePlan } from './plan.js';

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
 * Runs the work in each room. A room has at most one run, a list of steps:
 *   { memberId, do, check, files }   memberId null means "whoever is free"
 * A task starts with one step. Whoever takes it splits the work, which adds
 * the other steps, so a simple request costs one AI turn and no more.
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
      run: run && {
        paused: run.paused, index: run.index, planning: run.limit > 1 && !run.planned,
        steps: run.steps.map(({ memberId, do: task, check }) => ({ memberId, do: task, check })),
      },
      live: live && { memberId: live.memberId, name: live.name, text: live.text, since: live.since, phase: live.text ? 'replying' : live.phase },
    };
  }

  /** After a restart: unfinished work waits, paused, for the user to go on. */
  restore() {
    for (const { roomId, run } of this.store.unfinishedRuns()) {
      if (!run.paused) this.#post(roomId, { authorType: 'system', authorName: '系统', text: '上次软件在任务中途关闭了。已完成的部分都在，点“继续”接着做。' });
      this.#state(roomId).run = { ...run, paused: true, failed: new Set() };
      this.#changed(roomId);
    }
  }

  #changed(roomId) {
    const { run } = this.#state(roomId);
    this.store.setRun(roomId, run && { ...run, failed: undefined });
    this.emit({ type: 'run', roomId, ...this.snapshot(roomId) });
  }

  #post(roomId, message, fileIds) {
    if (!this.store.room(roomId)) return; // deleted meanwhile
    const saved = this.store.addMessage(roomId, message, fileIds);
    this.emit({ type: 'message', roomId, message: saved });
    return saved.id;
  }

  userMessage(roomId, text, fileIds = []) {
    this.#post(roomId, { authorType: 'user', authorName: '用户', text }, fileIds);
    let room = this.store.room(roomId);
    if (room.autoName) {
      const name = text.replace(/@\S+/g, '').trim().split('\n')[0].slice(0, 40);
      if (name) room = this.store.updateRoom(roomId, { name, autoName: false });
    }
    const mentioned = findMentions(text, this.store.members(roomId).filter((m) => m.enabled));
    if (mentioned.length > 1 && EVERYONE.some((w) => text.includes(`@${w}`))) this.everyone(roomId);
    else if (mentioned.length) this.#begin(roomId, { steps: mentioned.slice(0, room.maxTurns).map((m) => ({ memberId: m.id })) });
    else if (room.mode === 'auto') this.task(roomId);
    else {
      // Manual mode: one AI answers, unless someone is still due to speak.
      const { run } = this.#state(roomId);
      if (!run || run.paused || run.index >= run.steps.length - 1) this.#begin(roomId, { steps: [{ memberId: null }] });
    }
  }

  /** The AIs split the work themselves, in at most maxTurns turns. */
  task(roomId) { this.#begin(roomId, { steps: [{ memberId: null }], limit: this.store.room(roomId).maxTurns }); }

  /** Every available member gives a view of their own, in at most maxTurns turns. */
  everyone(roomId) { this.#begin(roomId, { everyone: true, steps: [] }); }

  /** Someone other than the last author checks the latest result. */
  check(roomId) {
    const last = this.store.contextMessages(roomId, 0).findLast((m) => m.authorType === 'ai');
    this.#begin(roomId, { steps: [{ memberId: null, not: last?.memberId, check: true, do: '独立检查最新的内容，改正后重新交付' }] });
  }

  speak(roomId, memberId) { this.#begin(roomId, { steps: [{ memberId }] }); }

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
    s.run.failed.clear(); // they may be reachable again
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
  #begin(roomId, { steps, limit = 1, everyone = false }) {
    const run = {
      steps: steps.map((x) => ({ do: '', check: false, files: null, ...x })),
      limit, everyone, index: 0, planned: false, paused: false, partialId: null, failed: new Set(),
    };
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
    if (run.everyone && !run.steps.length) {
      const ready = await this.#ready(roomId, run);
      run.steps = ready.slice(0, this.store.room(roomId)?.maxTurns).map((m) => ({ memberId: m.id, do: '说自己的看法', view: true, check: false, files: null }));
      if (!run.steps.length) run.steps.push({ memberId: null, do: '', check: false, files: null }); // reports why nobody can
      this.#changed(roomId);
    }
    while (active() && run.index < run.steps.length) {
      const step = run.steps[run.index];
      const assigned = step.memberId; // null when any member may take the step
      const member = await this.#who(roomId, run, step);
      if (!active()) return;
      if (!member) {
        const keep = run.limit > 1 || run.steps.length > 1;
        this.#post(roomId, { authorType: 'system', authorName: '系统', text: await this.#whyNobody(roomId) + (keep ? '任务已暂停，已完成的部分都在，恢复后点“继续”。' : '') });
        if (keep && active()) { run.paused = true; this.#changed(roomId); }
        break;
      }
      step.memberId = member.id;
      const outcome = await this.#turn(roomId, run, step, member);
      if (outcome === 'aborted') return; // the step is taken again after resume
      if (outcome === 'error') {
        run.failed.add(member.id);
        // In a task somebody else takes over. A member the user named does not
        // get replaced; the error message says what happened.
        if (run.limit > 1 || assigned === null) { step.memberId = null; continue; }
      }
      run.index++;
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
    return reasons.size ? `现在没有能发言的 AI：${[...reasons].join('；')}。` : '没有其他 AI 能接手。';
  }

  async #ready(roomId, run) {
    const ready = [];
    for (const m of this.store.members(roomId)) {
      if (!m.enabled || run.failed.has(m.id)) continue;
      if ((await this.adapters.get(m.adapter)?.status())?.state === 'online') ready.push(m);
    }
    // Scripted members only step in when there is no real AI.
    const real = ready.filter((m) => !this.adapters.get(m.adapter).scripted);
    return real.length ? real : ready;
  }

  async #who(roomId, run, step) {
    if (step.memberId !== null) {
      const m = this.store.member(step.memberId);
      if (m?.enabled) return m;
    }
    const ready = await this.#ready(roomId, run);
    const busy = new Set([step.not, ...run.steps.map((x) => x.memberId)]);
    return ready.find((m) => !busy.has(m.id)) ?? ready.find((m) => m.id !== step.not) ?? ready[0] ?? null;
  }

  async #turn(roomId, run, step, member) {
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
    try {
      if (!adapter) throw new AdapterError('offline', '未知的 AI 类型');
      await this.#compress(roomId, live);
      const room = this.store.room(roomId);
      if (!room) return 'aborted';
      const team = await this.#ready(roomId, run);
      const planning = run.index === 0 && run.limit > 1 && team.length > 1;
      if (planning) { run.steps.length = 1; step.do = ''; run.planned = false; } // a retry plans again
      const recent = this.store.contextMessages(roomId, room.summaryUpto);
      const company = (m) => this.adapters.get(m.adapter).company ?? '其他';
      const mixed = new Set(team.map(company)).size > 1;
      const request = buildRequest({
        room, member, step, recent,
        steps: run.steps, index: run.index,
        members: this.store.members(roomId),
        plan: planning ? { limit: run.limit, team: team.map((m) => m.name), companies: mixed && team.map((m) => `${m.name}（${company(m)}）`).join('、') } : null,
        files: filesFor({ step, recent, all: this.store.files(roomId) }),
      });

      let raw = '';
      let sent = 0; // how much of the visible text was passed on
      const show = () => {
        const visible = this.#visible(raw, planning && (() => this.#plan(roomId, run, raw, team, member)));
        if (visible.length <= sent) return;
        const text = visible.slice(sent);
        const first = !sent;
        sent = visible.length;
        live.text = visible;
        if (first) this.#changed(roomId);
        else this.emit({ type: 'delta', roomId, memberId: member.id, text });
      };
      const reply = await adapter.generate({
        ...request, model: member.model, signal: live.abort.signal,
        onRetry: () => { live.phase = 'retrying'; this.#changed(roomId); },
        onDelta: (t) => { raw += t; show(); },
      });
      raw = reply.text;
      if (planning) this.#plan(roomId, run, raw, team, member);
      const text = this.#visible(raw).trim();
      if (!text) throw new AdapterError('failed', '没有返回内容');
      const shared = run.steps.length > 1;
      s.live = null;
      this.#post(roomId, {
        authorType: 'ai', authorName: member.name, memberId: member.id, model: reply.model ?? model, text,
        kind: step.check ? 'conclusion' : '',
        plan: planning && shared ? run.steps.map((x) => ({ name: this.store.member(x.memberId)?.name ?? '', do: x.do, check: x.check })) : null,
        tokensIn: reply.tokensIn, tokensOut: reply.tokensOut,
      });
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

  /** The reply without the plan block. `onPlan` runs once the block is complete. */
  #visible(raw, onPlan) {
    const t = raw.trimStart();
    if (PLAN_START.startsWith(t.slice(0, PLAN_START.length))) {
      const end = t.indexOf(PLAN_END);
      if (end < 0) return '';
      onPlan?.();
      return t.slice(end + PLAN_END.length).trimStart();
    }
    return t;
  }

  /** Adds the steps the first speaker planned. */
  #plan(roomId, run, raw, team, member) {
    if (run.planned) return;
    const steps = parsePlan(raw, { team, first: member, limit: run.limit });
    if (!steps) return; // no usable plan: the reply stands on its own
    run.planned = true;
    run.steps[0].do = steps[0].do;
    run.steps.push(...steps.slice(1));
    this.#changed(roomId);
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
