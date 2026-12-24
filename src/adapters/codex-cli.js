import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AdapterError } from './base.js';
import { lines } from './lines.js';

const STATUS_TTL_MS = 5 * 60_000;
const RETRY_MS = 60_000; // after an answer that failed
const SILENCE_LIMIT_MS = 3 * 60_000;

// A chat member only talks: no commands, no web, no connected apps.
const CHAT_ONLY = {
  web_search: 'disabled',
  features: { shell_tool: false, unified_exec: false, apps: false, plugins: false, multi_agent: false, image_generation: false, browser_use: false, computer_use: false },
};

/** Finds the official Codex executable: on PATH, or inside the Codex desktop app. */
export async function findCodex(env = process.env) {
  const onPath = (env.Path ?? env.PATH ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'codex.exe'));
  const found = [env.CODEX_CLI_PATH, ...onPath].find((c) => c && existsSync(c));
  if (found) return found;
  const folder = await new Promise((resolve) => execFile('powershell.exe',
    ['-NoProfile', '-Command', '(Get-AppxPackage OpenAI.Codex).InstallLocation'], { windowsHide: true, timeout: 20_000 },
    (_, out) => resolve(String(out ?? '').trim())));
  const inApp = folder && path.join(folder, 'app', 'resources', 'codex.exe');
  return inApp && existsSync(inApp) ? inApp : null;
}

/** The environment for the CLI, without keys that could move it to API billing. */
export const chatgptEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^(OPENAI|CODEX_API|CODEX_ACCESS)/i.test(k)));

/** GPT through Codex on a ChatGPT plan, using the CLI's own `app-server` protocol. */
export function createCodexCli({ cwd, exe, exeArgs = [], patience = 3000 }) {
  let file = exe ?? null;
  let cached = null;
  const models = [{ id: 'default', label: 'GPT（默认）' }];

  /** One short-lived app-server process. `onEvent` gets its notifications. */
  function connect(onEvent = () => {}) {
    const p = spawn(file, [...exeArgs, 'app-server'], { cwd, env: chatgptEnv(), windowsHide: true });
    const waiting = new Map();
    let id = 0;
    let stderr = '';
    const send = (m) => p.stdin.write(`${JSON.stringify(m)}\n`);
    const fail = (message) => {
      for (const { reject } of waiting.values()) reject(new AdapterError('failed', message));
      waiting.clear();
    };
    p.stdin.on('error', () => {});
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-1000); });
    p.on('error', (e) => fail(`无法启动 Codex：${e.message}`));
    p.on('close', () => { fail(stderr.trim().slice(0, 300) || 'Codex 意外退出'); onEvent('closed', {}); });
    lines(p.stdout, (line) => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      if (m.method && m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'not supported' } }); // it asks for a permission: no
      else if (m.method) onEvent(m.method, m.params ?? {});
      else if (waiting.has(m.id)) {
        const { resolve, reject } = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) reject(new AdapterError('failed', String(m.error.message).slice(0, 300)));
        else resolve(m.result);
      }
    });
    const call = (method, params) => new Promise((resolve, reject) => { waiting.set(++id, { resolve, reject }); send({ id, method, params }); });
    const ready = call('initialize', { clientInfo: { name: 'ai_boardroom', title: 'AI Boardroom', version: '1.0.0' }, capabilities: null })
      .then(() => send({ method: 'initialized' }));
    return { call, ready, close: () => p.kill() };
  }

  let last = null; // the latest answer, for while a new one is slow
  async function read() {
    if (!file || !existsSync(file)) file = exe ?? await findCodex(); // the app's folder changes with each update
    if (!file) return { state: 'offline', detail: '没有找到 Codex，请先安装 Codex 桌面版' };
    const c = connect();
    const timer = setTimeout(c.close, 30_000);
    try {
      await c.ready;
      const { account } = await c.call('account/read', {});
      if (!account) return { state: 'offline', detail: '尚未登录 ChatGPT，请打开 Codex 登录' };
      if (account.type !== 'chatgpt') return { state: 'offline', detail: 'Codex 当前不是 ChatGPT 会员登录，为避免 API 计费已停用' };
      const [limits, list] = await Promise.all([c.call('account/rateLimits/read', { excludeResetCreditDetails: true }), c.call('model/list', {})]);
      models.splice(1, Infinity, ...(list.data ?? []).filter((m) => !m.hidden).map((m) => ({ id: m.id, label: m.displayName })));
      const windows = [limits.rateLimits?.primary, limits.rateLimits?.secondary].filter(Boolean);
      const used = (minutes) => { const w = windows.find((x) => x.windowDurationMins === minutes); return w ? w.usedPercent / 100 : null; };
      const usage = { fiveHour: used(300), sevenDay: used(10080) };
      const plan = String(account.planType ?? '').replace(/^./, (ch) => ch.toUpperCase());
      // Codex would go on with bought credits here. This app never spends money.
      const full = windows.filter((w) => w.usedPercent >= 100);
      if (limits.ordinaryUsageAllowed === false || full.length) {
        const resets = Math.max(0, ...(full.length ? full : windows).map((w) => w.resetsAt ?? 0)) * 1000;
        return { state: 'limited', detail: 'Codex 额度已用完', resetsAt: resets || Date.now() + 60 * 60_000, usage };
      }
      return { state: 'online', detail: `ChatGPT ${plan} 会员`, usage };
    } catch (e) {
      if (last?.state === 'limited' && last.resetsAt > Date.now()) return last; // still true, whatever went wrong now
      return { state: 'offline', detail: /[一-龥]/.test(e.message) ? e.message : '暂时连不上 ChatGPT，稍后自动再试', again: true };
    } finally {
      clearTimeout(timer);
      c.close();
    }
  }

  return {
    id: 'codex-cli',
    label: 'GPT（ChatGPT 会员，经 Codex）',
    company: 'OpenAI',
    reads: '图片',
    about: 'OpenAI 的型号，适合编程和多步任务',
    models,
    summaryModel: null,

    async status(force = false) {
      const stale = !cached || Date.now() - cached.at > STATUS_TTL_MS;
      if (force || stale) {
        const now = { at: Date.now(), value: read().then((v) => {
          if (v.again) now.at = Date.now() - STATUS_TTL_MS + RETRY_MS;
          last = v;
          return v;
        }) };
        cached = now;
      }
      if (force) return cached.value;
      // The others should not wait for a slow answer from here.
      let timer;
      const late = new Promise((r) => { timer = setTimeout(() => r(last ?? { state: 'offline', detail: '正在连接 ChatGPT…', soon: true }), patience); });
      return Promise.race([cached.value, late]).finally(() => clearTimeout(timer));
    },

    async generate({ system, prompt, files = [], model, signal, onDelta }) {
      const st = await this.status();
      if (st.state !== 'online') throw new AdapterError(st.state, st.detail);
      if (files.some((f) => !f.mime.startsWith('image/'))) throw new AdapterError('failed', 'GPT 这边暂时读不了 PDF，请换一位成员或上传文字版');
      if (signal?.aborted) throw new AdapterError('aborted', '已中断');

      let text = '';
      let final = '';
      let usage = {};
      let failure = null;
      let timer;
      let finish;
      const finished = new Promise((resolve) => { finish = resolve; });
      const alive = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { failure ??= new AdapterError('failed', 'Codex 长时间没有响应'); c.close(); }, SILENCE_LIMIT_MS);
      };
      const c = connect((method, e) => {
        if (method === 'closed') return finish(null);
        alive();
        if (method === 'item/agentMessage/delta') { text += e.delta; onDelta?.(e.delta); }
        else if (method === 'item/completed' && e.item?.type === 'agentMessage') final = e.item.text;
        else if (method === 'thread/tokenUsage/updated') usage = e.tokenUsage?.total ?? usage;
        else if (method === 'turn/completed') finish(e.turn);
      });
      const onAbort = () => { failure = new AdapterError('aborted', '已中断'); c.close(); };
      signal?.addEventListener('abort', onAbort, { once: true });
      alive();
      try {
        await c.ready;
        const { thread } = await c.call('thread/start', {
          model: model && model !== 'default' ? model : null, cwd, ephemeral: true,
          sandbox: 'read-only', approvalPolicy: 'never', baseInstructions: system, config: CHAT_ONLY,
        });
        await c.call('turn/start', {
          threadId: thread.id, effort: 'low',
          input: [{ type: 'text', text: prompt, text_elements: [] },
            ...files.map((f) => ({ type: 'image', url: `data:${f.mime};base64,${f.data.toString('base64')}` }))],
        });
        const turn = await finished;
        if (failure) throw failure;
        if (turn?.status !== 'completed') {
          const info = turn?.error?.codexErrorInfo;
          if (info === 'usageLimitExceeded' || info === 'rateLimitExceeded') throw new AdapterError('limited', 'Codex 额度已用完');
          throw new AdapterError('failed', String(turn?.error?.message ?? 'Codex 意外退出').slice(0, 300));
        }
        return { text: (final || text).trim(), tokensIn: usage.inputTokens ?? 0, tokensOut: usage.outputTokens ?? 0 };
      } catch (e) {
        throw failure ?? e;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        c.close();
        cached = null; // the limits have changed
      }
    },
  };
}
