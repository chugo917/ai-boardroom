import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { AdapterError } from './adapters/base.js';
import { KEEP_RECENT, buildRequest, filesFor, needsSummary, plainSummary, summaryRequest } from './context.js';
import { MAX_HANDOVERS, readLead, readResult } from './lead.js';
import { readTalk } from './talk.js';
import { changesSince, describeFolder, describeRequest, keepCopy, renameFolder, undo } from './work.js';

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
 * A task starts with one step, for the lead. The lead answers, or hands out work,
 * which adds a step for each member it names and then one for itself, to look at
 * what came back. So a simple request costs one AI turn and no more.
 * A check asked for by the user in a room with a work folder sends the work back
 * and is repeated, until it passes or the turns are used up.
 * In free talk each speaker decides who goes on, which adds one step at a time.
 */
/** A room's name from the first thing the user asked: the first part of the sentence. */
export function titleOf(text) {
  const line = text.replace(/@\S+/g, '').trim().replace(/^帮我做[：:]\s*/, '').split('\n')[0].trim();
  const part = line.match(/^.{4,}?(?=[，。；！？,;!?])/)?.[0] ?? line;
  return part.slice(0, 40);
}

export class Engine {
  /**
   * `copies` is the folder for undo copies, `hookUrl` the address where a CLI asks
   * for the user's permission. Without them members only talk.
   */
  constructor({ store, adapters, emit = () => {}, copies = null, hookUrl = null }) {
    this.store = store;
    this.adapters = adapters;
    this.emit = emit;
    this.rooms = new Map();
    this.copies = copies;
    this.hookUrl = hookUrl;
    this.asking = new Map(); // token -> { roomId, live } of a turn that may ask
  }

  #state(roomId) {
    if (!this.rooms.has(roomId)) this.rooms.set(roomId, { run: null, live: null, chain: Promise.resolve() });
    return this.rooms.get(roomId);
  }

  snapshot(roomId) {
    const { run, live } = this.#state(roomId);
    return {
      run: run && {
        paused: run.paused, index: run.index, planning: run.lead && run.index === 0, plan: run.plan, lead: run.lead,
        free: run.free, limit: run.limit,
        steps: run.steps.map(({ memberId, do: task, check }) => ({ memberId, do: task, check })),
      },
      live: live && { memberId: live.memberId, name: live.name, text: live.text, since: live.since, phase: live.phase, doing: live.doing, ask: live.asks[0] && { id: live.asks[0].id, ...live.asks[0].request } },
    };
  }

  /** After a restart: unfinished work waits, paused, for the user to go on. */
  restore() {
    for (const { roomId, run } of this.store.unfinishedRuns()) {
      if (!run.paused) this.#post(roomId, { authorType: 'system', authorName: '系统', text: '上次软件在任务中途关闭了。已完成的部分都在，点“继续”接着做。' });
      if (run.copy) this.#keepChanges(roomId, run, '软件关闭前');
      this.#state(roomId).run = { ...run, copy: null, paused: true, failed: new Set() };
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
      const name = titleOf(text);
      if (name) room = this.store.updateRoom(roomId, { name, autoName: false });
      if (name && room.workDir) room = this.store.updateRoom(roomId, { workDir: renameFolder(room.workDir, room) });
    }
    const mentioned = findMentions(text, this.store.members(roomId).filter((m) => m.enabled));
    if (mentioned.length > 1 && EVERYONE.some((w) => text.includes(`@${w}`))) this.everyone(roomId);
    else if (room.mode === 'free') this.talk(roomId, mentioned[0]?.id);
    else if (room.mode === 'auto' && mentioned.length < 2) this.task(roomId, mentioned[0]?.id);
    else if (mentioned.length) this.#begin(roomId, { steps: mentioned.slice(0, room.maxTurns).map((m) => ({ memberId: m.id })) });
    else {
      // Manual mode: one AI answers, unless someone is still due to speak.
      const { run } = this.#state(roomId);
      if (!run || run.paused || run.index >= run.steps.length - 1) this.#begin(roomId, { steps: [{ memberId: null }] });
    }
  }

  /** A CLI wants to do something its rules don't allow. True only if the user clicks yes. */
  permission(token, event) {
    const turn = this.asking.get(token);
    if (!turn) return false;
    return new Promise((resolve) => {
      turn.live.asks.push({ id: randomUUID(), request: describeRequest(event), resolve });
      this.#changed(turn.roomId);
    });
  }

  answer(roomId, id, allow) {
    const asks = this.#state(roomId).live?.asks ?? [];
    const i = asks.findIndex((a) => a.id === id);
    if (i < 0) return;
    asks.splice(i, 1)[0].resolve(allow === true);
    this.#changed(roomId);
  }

  /** Puts back the files one message changed. */
  undo(message) {
    undo(this.store.room(message.roomId).workDir, this.#copyPath(message.roomId, message.changes.copy), message.changes.files);
    this.store.setChanges(message.id, { ...message.changes, undone: true });
  }

  copyOf(message) { return this.#copyPath(message.roomId, message.changes.copy); }

  #copyPath(roomId, copy) { return path.join(this.copies, String(roomId), String(copy)); }

  /** What the turn changed in the work folder, or null. */
  #changes(roomId, run) {
    const { copy } = run;
    if (!copy) return null;
    run.copy = null;
    const files = changesSince(this.store.room(roomId).workDir, this.#copyPath(roomId, copy));
    return files && { copy, files, undone: false };
  }

  /** After a turn that did not end well, its changes still get a message, to look at or undo. */
  #keepChanges(roomId, run, who) {
    try {
      const changes = this.#changes(roomId, run);
      if (changes) this.#post(roomId, { authorType: 'system', authorName: '系统', kind: 'changes', text: `${who}已经改了这些文件`, changes });
    } catch (e) { console.error(e); }
  }

  /**
   * One AI leads the work, in at most maxTurns turns. Without a name it is
   * whoever led the work that is still open, or else the first member.
   */
  task(roomId, leadId = this.#state(roomId).leadId ?? null) {
    this.#begin(roomId, { lead: true, steps: [{ memberId: leadId, lead: true }], limit: this.store.room(roomId).maxTurns });
  }

  /** The user wants to hear the others on what was said last. */
  discuss(roomId) { this.#begin(roomId, { lead: true, steps: [{ memberId: null, lead: true, discuss: true }], limit: Math.max(3, this.store.room(roomId).maxTurns) }); }

  /** Goes on with a task that stopped at the limit. Its last speaker was the lead. */
  goOn(roomId) { this.task(roomId, this.store.contextMessages(roomId, 0).findLast((m) => m.authorType === 'ai')?.memberId); }

  /** The AIs talk among themselves until they are done, in at most talkTurns turns. */
  talk(roomId, firstId = null) { this.#begin(roomId, { free: true, steps: [{ memberId: firstId }], limit: this.store.room(roomId).talkTurns }); }

  /** Every available member gives a view of their own, in at most maxTurns turns. */
  everyone(roomId) { this.#begin(roomId, { everyone: true, steps: [] }); }

  /** Someone other than the last author checks the latest result. */
  check(roomId) {
    const last = this.store.contextMessages(roomId, 0).findLast((m) => m.authorType === 'ai');
    const room = this.store.room(roomId);
    const step = { memberId: null, not: last?.memberId, check: true, do: room.work ? '最新做好的东西' : '独立检查最新的内容，改正后重新交付' };
    this.#begin(roomId, { steps: [step], limit: room.work ? room.maxTurns : 1 });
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

  /** A member is gone, or no longer takes part. Work goes on with `heir`, or with whoever is there. */
  leave(roomId, memberId, heir = null) {
    const { run, live } = this.#state(roomId);
    if (run) {
      const next = run.index + (live?.memberId === memberId ? 1 : 0);
      if (!heir) run.steps = run.steps.filter((x, i) => i < next || !x.view || x.memberId !== memberId);
      run.steps.forEach((x, i) => { if (i >= next && x.memberId === memberId) x.memberId = heir; });
    }
    if (live?.memberId === memberId) {
      live.left = { heir };
      live.abort.abort();
    }
    this.#changed(roomId);
  }

  idle(roomId) { return this.#state(roomId).chain; }

  // A new run replaces the old one. The current speaker finishes first.
  #begin(roomId, { steps, limit = 1, everyone = false, free = false, lead = false }) {
    const run = {
      steps: steps.map((x) => ({ do: '', check: false, files: null, ...x })),
      limit, everyone, free, lead, plan: null, handed: 0, silent: 0, index: 0, writer: null, paused: false, partialId: null, failed: new Set(),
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
      if (outcome.after) this.#continue(roomId, run, outcome.after);
      else if (outcome.made && !run.free) await this.#next(roomId, run, step, member, outcome);
      if (outcome.talk) await this.#follow(roomId, run, member, outcome.talk);
      if (outcome === 'aborted') return; // the step is taken again after resume
      if (outcome.left) {
        if (outcome.left.heir) { step.memberId = outcome.left.heir; continue; }
        // Somebody else does the step, unless the user wanted to hear just this member.
        if (!step.view && (run.limit > 1 || assigned === null)) { step.memberId = null; continue; }
      }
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

  /** Work in the folder: makes sure it is checked, and sent back if the check says so. */
  async #next(roomId, run, step, member, { changed, redo }) {
    const note = (text) => this.#post(roomId, { authorType: 'system', authorName: '系统', text });
    if (changed && !step.check) run.writer = member.id;
    else if (run.lead && step.looks && run.writer !== member.id) run.writer = null;
    const left = run.limit - run.steps.length;
    const last = run.index === run.steps.length - 1;
    if (step.check && redo) {
      const writer = await this.#writer(roomId, run);
      if (!writer) return note('检查认为还要改，但现在没有能动手的 AI。');
      if (left < 1) return note(`到 ${run.limit} 次发言的上限了，检查认为还要改。点“接着改”再来一轮。`);
      run.steps.push({ memberId: writer.id, do: '按检查意见改好', check: false, fix: true, files: null });
      if (left > 1) run.steps.push({ memberId: member.id, not: writer.id, do: '改过的地方', check: true, files: null });
    } else if (last && !step.check && changed) {
      const others = (await this.#ready(roomId, run)).filter((m) => m.id !== member.id);
      if (left > 0 && others.length) {
        // Prefer a check by another company; it has other blind spots.
        const checker = others.find((m) => m.adapter !== member.adapter) ?? others[0];
        run.steps.push({ memberId: checker.id, not: member.id, do: '做好的东西', check: true, files: null });
      } else if (run.limit > 1) note('做好了，但发言次数用完或没有别的 AI，所以没有人检查过。');
    }
  }

  /** What a lead's reply means for the run. Decided before the reply is shown, because it may be the result. */
  async #decide(roomId, run, member, { text, names, hand, user, unfinished }, changed) {
    if (changed) run.writer = member.id;
    else if (run.writer !== member.id) run.writer = null; // the lead has looked at it
    const left = run.limit - run.steps.length;
    const others = (await this.#ready(roomId, run)).filter((m) => m.id !== member.id);
    const back = { memberId: member.id, lead: true };
    const more = '点“接着做”再来一轮。';
    if (user) return { open: true };
    const named = [...new Set(names)].map((n) => others.find((m) => m.name === n)).filter(Boolean);
    if (hand && named.length && left > 0 && run.handed < MAX_HANDOVERS) {
      run.handed++;
      return { open: true, steps: [{ memberId: named[0].id, lead: true, took: member.name }] };
    }
    if (named.length && left > 1) {
      const looks = /检查|核对|复查|审/.test(text);
      return { open: true, steps: [...named.slice(0, left - 1).map((m) => ({ memberId: m.id, report: member.name, looks })), back] };
    }
    if (named.length || unfinished) return { open: true, note: left < 2 ? `到 ${run.limit} 次发言的上限了，还没全部做完。${more}` : `还没全部做完，先停在这里。${more}` };
    if (run.writer === member.id) { // nobody checks their own work
      const checker = others.find((m) => m.adapter !== member.adapter) ?? others[0];
      if (checker && left > 1) return { open: true, steps: [{ memberId: checker.id, report: member.name, check: true, looks: true }, back] };
      return { done: true, note: '做好了，但发言次数用完或没有别的 AI，所以没有人检查过。' };
    }
    return { done: true };
  }

  #continue(roomId, run, { steps = [], note, open }) {
    run.steps.push(...steps.map((x) => ({ do: '', check: false, files: null, ...x })));
    if (note) this.#post(roomId, { authorType: 'system', authorName: '系统', text: note });
    const s = this.#state(roomId);
    if (s.run === run) s.leadId = open ? steps.findLast((x) => x.lead)?.memberId ?? run.steps[run.index].memberId : null;
  }

  /** Who should put things right: the one who made them, or else anyone who can. */
  async #writer(roomId, run) {
    const able = (await this.#ready(roomId, run)).filter((m) => this.adapters.get(m.adapter).work);
    const maker = run.writer ?? this.store.contextMessages(roomId, 0).findLast((m) => m.changes && !m.changes.undone)?.memberId;
    return able.find((m) => m.id === maker) ?? able[0] ?? null;
  }

  /** Adds the next turn of a free talk, unless it has come to an end. */
  async #follow(roomId, run, member, { text, next, over }) {
    run.silent = text ? 0 : run.silent + 1;
    const others = (await this.#ready(roomId, run)).filter((m) => m.id !== member.id);
    // It is also over when two in a row, or everyone else, had nothing to add.
    if (over || !others.length || run.silent >= Math.min(2, others.length)) return;
    if (run.steps.length >= run.limit) {
      this.#post(roomId, { authorType: 'system', authorName: '系统', text: `聊到 ${run.limit} 次的上限了，先停在这里。想听下去就点“继续聊”。` });
      return;
    }
    run.steps.push({ memberId: others.find((m) => m.name === next)?.id ?? null, do: '', check: false, files: null });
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
    if (run.free) {
      const ready = await this.#ready(roomId, run);
      const before = run.steps.slice(0, run.index).map((x) => x.memberId);
      const last = this.store.member(before.at(-1) ?? null);
      const others = ready.filter((m) => m.id !== last?.id);
      // Without a name: whoever was quiet the longest, if possible from another company.
      const rank = (m) => before.lastIndexOf(m.id) * 2 + (m.adapter === last?.adapter ? 1 : 0);
      return others.find((m) => m.id === step.memberId) ?? others.sort((a, b) => rank(a) - rank(b))[0] ?? null;
    }
    if (step.memberId !== null) {
      const m = this.store.member(step.memberId);
      if (m?.enabled) return m;
    }
    const ready = await this.#ready(roomId, run);
    const busy = new Set([step.not, ...run.steps.map((x) => x.memberId)]);
    const author = step.check && this.store.member(step.not ?? null)?.adapter; // another company has other blind spots
    return (author && ready.find((m) => !busy.has(m.id) && m.adapter !== author)) || (ready.find((m) => !busy.has(m.id)) ?? ready.find((m) => m.id !== step.not) ?? ready[0] ?? null);
  }

  async #turn(roomId, run, step, member) {
    const s = this.#state(roomId);
    const adapter = this.adapters.get(member.adapter);
    const live = { memberId: member.id, name: member.name, text: '', phase: 'thinking', since: Date.now(), abort: new AbortController(), asks: [], doing: '' };
    const token = randomUUID();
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
      const leading = !!step.lead && run.limit > 1 && team.length > 1;
      if (step.report) step.instead ??= member.name; // whom the lead asked, if somebody else takes over
      let recent = this.store.contextMessages(roomId, room.summaryUpto);
      if (step.report) {
        // Those who got work in the same round think for themselves; only the lead sees all of it.
        const asked = recent.findLastIndex((m) => m.authorName === step.report);
        recent = recent.filter((m, i) => i <= asked || m.authorType !== 'ai');
      }
      const company = (m) => this.adapters.get(m.adapter).company ?? '其他';
      const mixed = new Set(team.map(company)).size > 1;
      const companies = mixed && team.map((m) => `${m.name}（${company(m)}）`).join('、');
      const names = team.map((m) => m.name);
      // What each can really do here, so the lead gives work to whoever suits it.
      const able = (m) => {
        const a = this.adapters.get(m.adapter);
        return `${m.name}（${[a.company, room.work && this.copies && a.work && '能写文件', room.web && a.web && '能上网查资料', a.reads && `能看${a.reads}`, a.free && '用免费额度'].filter(Boolean).join('，')}）`;
      };
      // In a talk everybody reads a file once.
      if (run.free && run.steps.slice(0, run.index).some((x) => x.memberId === member.id)) step.files = [];
      const web = room.web && !!adapter.web;
      const works = room.work && !!this.copies;
      const work = works && !!adapter.work;
      if (work) {
        const copy = Date.now();
        keepCopy(room.workDir, this.#copyPath(roomId, copy));
        run.copy = copy;
        this.asking.set(token, { roomId, live });
        this.#changed(roomId);
      }
      const changed = [...new Set(recent.filter((m) => m.changes && !m.changes.undone).reverse().flatMap((m) => m.changes.files.filter((f) => f.after).map((f) => f.path)))];
      const checksFiles = works && step.check && !run.lead;
      const folder = works ? { dir: room.workDir, ...describeFolder(room.workDir, work ? [] : changed) } : null;
      const workTeam = works ? team.filter((m) => this.adapters.get(m.adapter).work).map((m) => m.name) : [];
      const request = buildRequest({
        room, member, step, recent,
        plan: run.plan,
        members: this.store.members(roomId),
        lead: leading ? { turn: run.index + 1, limit: run.limit, team: names, abilities: team.map(able).join('、'), mixed, workers: workTeam.length ? workTeam : null, plan: run.plan, discuss: step.discuss, took: step.took, handed: run.handed } : null,
        talk: run.free ? { limit: run.limit, turn: run.index + 1, team: names, companies } : null,
        work, folder, workTeam,
        web, webTeam: room.web ? team.filter((m) => this.adapters.get(m.adapter).web).map((m) => m.name) : [],
        files: filesFor({ step, recent, all: this.store.files(roomId) }),
      });

      let raw = '';
      let sent = 0; // how much of the visible text was passed on
      const show = () => {
        const visible = run.free ? readTalk(raw).text : checksFiles ? readResult(raw).text : leading ? readLead(raw).text : raw.trimStart();
        if (visible.length <= sent) return;
        const text = visible.slice(sent);
        const first = live.phase !== 'replying';
        live.phase = 'replying';
        sent = visible.length;
        live.text = visible;
        if (first) this.#changed(roomId);
        else this.emit({ type: 'delta', roomId, memberId: member.id, text });
      };
      const reply = await adapter.generate({
        ...request, model: member.model, signal: live.abort.signal, web,
        work: work && { dir: room.workDir, hook: this.hookUrl(token) },
        onWork: (doing) => { live.phase = 'working'; live.doing = doing; this.#changed(roomId); },
        onSearch: () => { live.phase = 'searching'; this.#changed(roomId); },
        onRetry: () => { live.phase = 'retrying'; this.#changed(roomId); },
        onDelta: (t) => { raw += t; show(); },
      });
      raw = reply.text;
      const talk = run.free && readTalk(raw);
      const changes = this.#changes(roomId, run);
      const result = checksFiles && !talk && readResult(raw);
      const lead = leading && readLead(raw);
      const text = (talk ? talk.text : result ? result.text : lead ? lead.text || (lead.plan ? '计划在上面，开始做。' : '') : raw.trim()) || (changes ? '改好了。' : '');
      if (!text && talk && run.index > 0) return { talk }; // nothing to add this time
      if (!text) throw new AdapterError('failed', '没有返回内容');
      const after = lead ? await this.#decide(roomId, run, member, lead, !!changes) : null;
      const began = !run.plan;
      if (lead?.plan) run.plan = lead.plan;
      else if (after?.done && run.plan) run.plan = run.plan.map((x) => ({ ...x, done: true })); // it says the goal is reached
      s.live = null;
      this.#post(roomId, {
        authorType: 'ai', authorName: member.name, memberId: member.id, model: reply.model ?? model,
        text: reply.sources ? `${text}\n\n查过的网页：${reply.sources}` : text,
        kind: lead ? (after.done && run.index > 0 ? 'conclusion' : '') : step.check && !run.lead && !result?.redo ? 'conclusion' : '',
        // Shown where it was made and where the work stopped; in between it is above the input box.
        plan: lead && run.plan && (began || !after.steps) ? { steps: run.plan } : null,
        changes, tokensIn: reply.tokensIn, tokensOut: reply.tokensOut,
      });
      return { talk, after, made: works, changed: !!changes, redo: !!result?.redo };
    } catch (e) {
      s.live = null;
      if (live.text.trim()) {
        run.partialId = this.#post(roomId, { authorType: 'ai', authorName: member.name, memberId: member.id, model, text: live.text, status: 'interrupted' });
      }
      if (run.copy) this.#keepChanges(roomId, run, `${member.name}停下之前`);
      if (e.code === 'aborted' && live.left && s.run === run && !run.paused) {
        run.partialId = null; // what was said stays
        return { left: live.left };
      }
      if (e.code === 'aborted') return 'aborted';
      this.#post(roomId, { authorType: 'system', authorName: '系统', kind: 'error', memberId: member.id, text: `${member.name} 无法回复：${e.message}` });
      return 'error';
    } finally {
      s.live = null;
      this.asking.delete(token);
      for (const a of live.asks) a.resolve(false);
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
