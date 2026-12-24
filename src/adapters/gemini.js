import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { AdapterError } from './base.js';
import { lines } from './lines.js';

const SILENCE_LIMIT_MS = 3 * 60_000;
const SWITCH_MS = 5000; // without a first word by then, another model is asked too
const FIRST_WORD_MS = 25_000; // a model that needs longer is overloaded
const BUSY_MS = 5 * 60_000;

/** Free daily limits start again at midnight in California. */
export function nextReset(now = new Date()) {
  const [h, m, s] = now.toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles' }).split(':').map(Number);
  return now.getTime() + (86400 - (h * 3600 + m * 60 + s)) * 1000;
}

/**
 * Gemini through Google's API with the user's own free key. Only models that
 * Google lists as free are offered, and the key stays in `keyFile` on this PC.
 */
export function createGemini({ keyFile, switchMs = SWITCH_MS, firstWordMs = FIRST_WORD_MS, base = 'https://generativelanguage.googleapis.com/v1beta' }) {
  let key = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '';
  let rejected = false;
  let limit = null; // { resetsAt }
  const busy = new Map(); // model id -> until when it is tried last
  const setBusy = (m, until = Date.now() + BUSY_MS) => busy.set(m.id, until);
  let standIn = 'gemini-3.5-flash-lite'; // the one that last answered for another; at first the one that is rarely overloaded

  const headers = (k) => ({ 'x-goog-api-key': k, 'content-type': 'application/json' });
  const errorOf = async (res) => (await res.json().catch(() => null))?.error ?? {};

  function toError(status, { code = '', message = '' }) {
    if (status === 401 || code === 'authentication' || /API key not valid/i.test(message)) {
      rejected = true;
      return new AdapterError('offline', 'Gemini 不接受这个 key，请重新填写');
    }
    if (status === 429 || /quota|rate_limit|too_many|RESOURCE_EXHAUSTED/i.test(code)) {
      const daily = /quota_exceeded/i.test(code) || /per ?day/i.test(message);
      return Object.assign(new AdapterError('limited', daily ? 'Gemini 今天的免费额度已用完' : 'Gemini 免费额度限制了速度，请等一分钟'), { resetsAt: daily ? nextReset() : Date.now() + 60_000 });
    }
    if (status === 503 || code === 'service_unavailable') return new AdapterError('failed', 'Gemini 的免费服务器现在太忙，试了几个型号都不行，请过几分钟再试');
    return new AdapterError('failed', `Gemini 出错：${String(message || status).slice(0, 300)}`);
  }

  /** The models in the order they would be asked now. */
  function orderFor(models, first) {
    const rank = (m) => ((busy.get(m.id) ?? 0) > Date.now() ? 4 : 0) + (m === first ? 0 : m.id === standIn ? 1 : 2);
    return [...models].sort((a, b) => rank(a) - rank(b));
  }

  return {
    id: 'gemini',
    label: 'Gemini（谷歌免费 key）',
    company: 'Google',
    reads: '图片和 PDF',
    free: true,
    models: [{ id: 'gemini-helium', label: 'Gemini Helium', about: '速度快，适合多步任务和从长资料里找信息' },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', about: '适合日常编程、看图、分析' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', about: '适合编程和复杂的任务' },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', about: '又快又省的轻量型号，适合出点子、写短文案、快速挑错，难的推理不要只靠它' }],
    summaryModel: 'gemini-3.5-flash-lite',

    /** The model that will most likely answer. */
    using(model) { return orderFor(this.models, this.models.find((m) => m.id === model) ?? this.models[0])[0]; },

    async status() {
      if (!key) return { state: 'offline', detail: '还没有连接 Gemini', needsKey: true };
      if (rejected) return { state: 'offline', detail: 'Gemini 不接受这个 key，请重新填写', needsKey: true };
      if (limit && Date.now() >= limit.resetsAt) limit = null;
      if (limit) return { state: 'limited', detail: 'Gemini 免费额度受限', resetsAt: limit.resetsAt };
      return { state: 'online', detail: 'Gemini 免费版' };
    },

    /** Checks a key with a call that generates nothing, then stores it. */
    async setKey(value) {
      let res;
      try { res = await fetch(`${base}/models`, { headers: headers(value), signal: AbortSignal.timeout(20_000) }); } catch {
        throw new AdapterError('offline', '连不上谷歌，请检查网络');
      }
      if (!res.ok) {
        const e = await errorOf(res);
        throw new AdapterError('offline', res.status === 400 || res.status === 401
          ? '谷歌不接受这个 key。请确认复制完整；刚创建的 key 要等一分钟左右才能用。' : `谷歌拒绝了这个 key：${String(e.message ?? res.status).slice(0, 200)}`);
      }
      await res.body?.cancel();
      writeFileSync(keyFile, value, { mode: 0o600 });
      key = value;
      rejected = false;
      limit = null;
      busy.clear();
    },

    /**
     * Google's free servers are often overloaded: a model refuses, or says nothing
     * for half a minute. So when one has not begun after a few seconds the next is
     * asked too, and the first to begin gives the answer. The others are stopped.
     */
    async generate(request) {
      let began = false;
      const once = () => this.race({ ...request, onDelta: (t) => { began = true; request.onDelta?.(t); } });
      try { return await once(); } catch (e) {
        if (!e.line || began || request.signal?.aborted) throw e;
        request.onRetry?.();
        await new Promise((r) => setTimeout(r, switchMs / 2));
        return once();
      }
    },

    async race({ model, onDelta, signal, ...request }) {
      const st = await this.status();
      if (st.state !== 'online') throw new AdapterError(st.state, st.detail);
      const first = this.models.find((m) => m.id === model) ?? this.models[0];
      const order = orderFor(this.models, first);
      const said = order[0]; // the one the request names as the member's model
      const wait = request.files?.length ? switchMs * 3 : switchMs;
      return new Promise((resolve, reject) => {
        const running = new Map(); // model -> its AbortController
        const errors = [];
        let next = 0;
        let winner = null;
        let timer;
        const begin = () => {
          clearTimeout(timer);
          if (winner || next === order.length) return;
          const m = order[next++];
          const stop = new AbortController();
          running.set(m, stop);
          timer = setTimeout(() => { setBusy(m); begin(); }, wait);
          const win = () => {
            winner = m;
            if (m !== first) standIn = m.id;
            busy.delete(m.id);
            clearTimeout(timer);
            for (const [other, s] of running) if (other !== m) s.abort();
          };
          this.once({ ...request, system: request.system.replaceAll(said.label, m.label).replaceAll(said.about, m.about), model: m.id, signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
            onDelta: (t) => { if (!winner) win(); if (winner === m) onDelta?.(t); } }).then((reply) => {
            if (!winner) win();
            if (winner === m) resolve({ ...reply, model: m.label });
          }, (e) => {
            running.delete(m);
            if (winner) return winner === m && reject(e);
            if (signal?.aborted || rejected) { winner = m; clearTimeout(timer); return reject(e); }
            errors.push(e);
            setBusy(m, e.resetsAt);
            if (next < order.length) return begin();
            if (running.size) return;
            clearTimeout(timer);
            // Each model has its own free limit, so only all of them together mean there is none left.
            if (errors.every((x) => x.code === 'limited')) limit = { resetsAt: Math.min(...errors.map((x) => x.resetsAt)) };
            reject(errors.find((x) => x.code !== 'limited') ?? e);
          });
        };
        begin();
      });
    },

    async once({ system, prompt, files = [], model, signal, onDelta }) {
      const stop = new AbortController();
      let silent = false;
      let timer;
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { silent = true; stop.abort(); }, SILENCE_LIMIT_MS);
      };
      const onAbort = () => stop.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      alive();
      let slow = false;
      const patience = setTimeout(() => { slow = true; stop.abort(); }, files.length ? firstWordMs * 4 : firstWordMs);
      try {
        const res = await fetch(`${base}/interactions?alt=sse`, {
          method: 'POST', headers: { ...headers(key), 'api-revision': '2026-05-20' }, signal: stop.signal,
          body: JSON.stringify({
            model,
            system_instruction: system,
            input: [...files.map((f) => ({ type: f.mime.startsWith('image/') ? 'image' : 'document', data: f.data.toString('base64'), mime_type: f.mime })),
              { type: 'text', text: prompt }],
            generation_config: { thinking_level: 'low' },
            stream: true,
            store: false,
          }),
        });
        if (!res.ok) throw toError(res.status, await errorOf(res));
        let text = '';
        let done = null;
        let failure = null;
        const body = Readable.fromWeb(res.body);
        lines(body, (line) => {
          alive();
          if (!line.startsWith('data:')) return;
          let e;
          try { e = JSON.parse(line.slice(5)); } catch { return; } // "[DONE]"
          if (e.event_type === 'step.delta' && e.delta?.type === 'text') { clearTimeout(patience); text += e.delta.text; onDelta?.(e.delta.text); }
          else if (e.event_type === 'interaction.completed') done = e.interaction;
          else if (e.event_type === 'error') failure = toError(0, e.error ?? {});
        });
        await new Promise((resolve, reject) => { body.on('end', resolve); body.on('error', reject); });
        if (failure) throw failure;
        if (!done) throw new AdapterError('failed', 'Gemini 的回复中途断开');
        return {
          text: text.trim(),
          tokensIn: done.usage?.total_input_tokens ?? 0,
          tokensOut: (done.usage?.total_output_tokens ?? 0) + (done.usage?.total_thought_tokens ?? 0),
        };
      } catch (e) {
        if (signal?.aborted) throw new AdapterError('aborted', '已中断');
        if (slow) throw toError(503, {});
        if (silent) throw new AdapterError('failed', 'Gemini 长时间没有响应');
        if (e instanceof AdapterError) throw e;
        console.error(`Gemini ${model}: ${e.cause?.code ?? e.name} ${e.cause?.message ?? e.message}`);
        throw Object.assign(new AdapterError('failed', '连不上 Gemini，请检查网络'), { line: true });
      } finally {
        clearTimeout(timer);
        clearTimeout(patience);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
