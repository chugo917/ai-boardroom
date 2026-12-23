import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { AdapterError } from './base.js';
import { lines } from './lines.js';

const SILENCE_LIMIT_MS = 3 * 60_000;
const RETRY_MS = 3000;
const FIRST_WORD_MS = 25_000; // a model that needs longer is overloaded

/** Free daily limits start again at midnight in California. */
export function nextReset(now = new Date()) {
  const [h, m, s] = now.toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles' }).split(':').map(Number);
  return now.getTime() + (86400 - (h * 3600 + m * 60 + s)) * 1000;
}

/**
 * Gemini through Google's API with the user's own free key. Only models that
 * Google lists as free are offered, and the key stays in `keyFile` on this PC.
 */
export function createGemini({ keyFile, retryMs = RETRY_MS, firstWordMs = FIRST_WORD_MS, base = 'https://generativelanguage.googleapis.com/v1beta' }) {
  let key = existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '';
  let rejected = false;
  let limit = null; // { resetsAt }
  const busy = new Map(); // model id -> until when it is tried last

  const headers = (k) => ({ 'x-goog-api-key': k, 'content-type': 'application/json' });
  const errorOf = async (res) => (await res.json().catch(() => null))?.error ?? {};

  function toError(status, { code = '', message = '' }) {
    if (status === 401 || code === 'authentication' || /API key not valid/i.test(message)) {
      rejected = true;
      return new AdapterError('offline', 'Gemini 不接受这个 key，请重新填写');
    }
    if (status === 429 || /quota|rate_limit|too_many|RESOURCE_EXHAUSTED/i.test(code)) {
      const daily = /quota_exceeded/i.test(code) || /per ?day/i.test(message);
      limit = { resetsAt: daily ? nextReset() : Date.now() + 60_000 };
      return new AdapterError('limited', daily ? 'Gemini 今天的免费额度已用完' : 'Gemini 免费额度限制了速度，请等一分钟');
    }
    if (status === 503 || code === 'service_unavailable') return Object.assign(new AdapterError('failed', 'Gemini 的免费服务器现在太忙，试了几个型号都不行，请过几分钟再试'), { busy: true });
    return new AdapterError('failed', `Gemini 出错：${String(message || status).slice(0, 300)}`);
  }

  return {
    id: 'gemini',
    label: 'Gemini（谷歌免费 key）',
    company: 'Google',
    reads: '图片和 PDF',
    free: true,
    models: [{ id: 'gemini-helium', label: 'Gemini Helium' }, { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' }, { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }, { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' }],
    summaryModel: 'gemini-3.5-flash-lite',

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
    },

    /**
     * Google's free servers are often overloaded for some seconds. So a busy
     * model is tried twice, then the other free ones once each.
     */
    async generate({ model, onDelta, onRetry, ...request }) {
      const st = await this.status();
      if (st.state !== 'online') throw new AdapterError(st.state, st.detail);
      const first = this.models.find((m) => m.id === model) ?? this.models[0];
      const order = [first, first, ...this.models.filter((m) => m !== first)];
      const isBusy = (m) => (busy.get(m.id) ?? 0) > Date.now();
      order.sort((a, b) => isBusy(a) - isBusy(b));
      let started = false;
      let slow = null; // no use asking the same one again
      for (const [i, m] of order.entries()) {
        if (m === slow) continue;
        try {
          const reply = await this.once({ ...request, model: m.id, onDelta: (t) => { started = true; onDelta?.(t); } });
          return { ...reply, model: m.label };
        } catch (e) {
          if (!e.busy || started || i === order.length - 1) throw e;
          busy.set(m.id, Date.now() + 60_000);
          onRetry?.();
          if (e.slow) slow = m;
          else if (i === 0) await new Promise((r) => setTimeout(r, retryMs));
          if (request.signal?.aborted) throw new AdapterError('aborted', '已中断');
        }
      }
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
        if (slow) throw Object.assign(toError(503, {}), { slow: true });
        if (silent) throw new AdapterError('failed', 'Gemini 长时间没有响应');
        if (e instanceof AdapterError) throw e;
        throw new AdapterError('failed', '连不上 Gemini，请检查网络');
      } finally {
        clearTimeout(timer);
        clearTimeout(patience);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
