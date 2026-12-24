import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { AdapterError } from './base.js';
import { lines } from './lines.js';

const STATUS_TTL_MS = 5 * 60_000;
const SILENCE_LIMIT_MS = 3 * 60_000;
// Addresses on this computer. Claude Code itself refuses names without a dot.
const WORK_SILENCE_MS = 45 * 60_000; // it may be waiting for the user, or for a long command
const LOCAL = ['127.0.0.1', '0.0.0.0', '[::1]'].map((d) => `WebFetch(domain:${d})`);
const MAX_RETRIES = 5; // about 17 seconds

/** Finds the official Claude Code executable. */
export function findClaude(env = process.env) {
  const candidates = [env.CLAUDE_CLI_PATH];
  for (const dir of (env.Path ?? env.PATH ?? '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, 'claude.exe'));
  candidates.push(path.join(homedir(), '.local', 'bin', 'claude.exe'));
  // A winget install is only on PATH for programs started after it.
  const winget = path.join(env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages');
  if (existsSync(winget)) {
    for (const d of readdirSync(winget)) if (d.startsWith('Anthropic.ClaudeCode_')) candidates.push(path.join(winget, d, 'claude.exe'));
  }
  return candidates.find((c) => c && existsSync(c)) ?? null;
}

/**
 * The environment for the CLI, without anything that would move the call from
 * the Claude subscription to API billing or to another provider.
 */
export function subscriptionEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    !/^(ANTHROPIC|CLAUDE)/i.test(k) || k.toUpperCase() === 'CLAUDE_CONFIG_DIR'));
}

/**
 * Options for a member that works in a folder. Files in the folder may be written
 * without asking. For anything else Claude Code asks at `hook`, where only the
 * user's click says yes; no answer means no. The user's own settings and any
 * instructions lying in the folder are not loaded.
 */
function workArgs({ dir, hook }, web) {
  const settings = {
    permissions: { defaultMode: 'default', allow: ['Edit(./**)', ...(web ? ['WebSearch'] : [])], ask: ['PowerShell', 'Bash', 'WebFetch'], deny: LOCAL },
    hooks: { PermissionRequest: [{ matcher: '*', hooks: [{ type: 'http', url: hook, timeout: WORK_SILENCE_MS / 1000 - 60 }] }] },
  };
  return ['--setting-sources', '', '--settings', JSON.stringify(settings), '--permission-mode', 'default',
    '--tools', `Read,Glob,Grep,Write,Edit,PowerShell,Bash${web ? ',WebSearch,WebFetch' : ''}`];
}

/** Stops the CLI, and with `all` also the commands it started. */
function endTree(p, all) {
  if (!all || !p.pid) return p.kill();
  spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => p.kill());
}

/** A few words on what a tool call does. */
function doing({ name, input = {} }) {
  const file = path.basename(String(input.file_path ?? ''));
  return { Write: `写 ${file}`, Edit: `改 ${file}`, Read: `看 ${file}`, PowerShell: '运行命令', Bash: '运行命令' }[name] ?? '查找文件';
}

/** [title, address] of the pages in a search result. */
function foundPages(content) {
  const list = content?.type === 'tool_result' && JSON.stringify(content.content ?? '').replace(/\\"/g, '"');
  return list ? [...list.matchAll(/\{"title":"([^"\[\]\\]+)","url":"(https?:\/\/[^"\s()]+)"/g)].map((m) => [m[1], m[2]]) : [];
}

export function createClaudeCode({ cwd, exe, exeArgs = [] }) {
  let cached = null;
  let limit = null; // { resetsAt }
  let usage = null; // { fiveHour, sevenDay } as fractions from 0 to 1

  const cli = () => exe ?? findClaude();
  const start = (args, dir = cwd) => spawn(cli(), [...exeArgs, ...args], { cwd: dir, env: subscriptionEnv(), windowsHide: true });

  function authStatus() {
    if (!cli()) return Promise.resolve({ state: 'offline', detail: '没有找到 Claude Code 命令行程序' });
    return new Promise((resolve) => {
      const p = start(['auth', 'status']);
      const timer = setTimeout(() => p.kill(), 20_000);
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('error', (e) => { clearTimeout(timer); resolve({ state: 'offline', detail: `无法启动 Claude Code：${e.message}` }); });
      p.on('close', () => {
        clearTimeout(timer);
        let s;
        try { s = JSON.parse(out); } catch { return resolve({ state: 'offline', detail: '无法读取 Claude Code 登录状态' }); }
        if (!s.loggedIn) return resolve({ state: 'offline', detail: '尚未登录 Claude', needsLogin: true });
        if (s.authMethod !== 'claude.ai') return resolve({ state: 'offline', detail: '当前不是 Claude 订阅登录，为避免 API 计费已停用', needsLogin: true });
        resolve({ state: 'online', detail: `Claude ${(s.subscriptionType ?? '').replace(/^./, (c) => c.toUpperCase())} 订阅`.replace('  ', ' ') });
      });
    });
  }

  function noteRateLimit(info) {
    const w = info.unifiedWindows ?? {};
    usage = { fiveHour: w.five_hour?.utilization ?? null, sevenDay: w.seven_day?.utilization ?? null };
    // Paid overage counts as "limited" too: this app must never spend extra money.
    if (info.status === 'rejected' || info.isUsingOverage) {
      limit = { resetsAt: info.resetsAt ? info.resetsAt * 1000 : Date.now() + 60 * 60_000 };
    }
  }

  return {
    id: 'claude-code',
    label: 'Claude（订阅）',
    company: 'Anthropic',
    web: true, // search is part of the subscription
    reads: '图片和 PDF',
    work: true, // can use files, under Claude Code's own permission rules
    models: [{ id: 'sonnet', label: 'Claude Sonnet', about: '速度和能力均衡，适合写代码、做网页、写长文、分析资料' },
      { id: 'haiku', label: 'Claude Haiku（省额度）', about: '最快最省，适合简单、量大的活' },
      { id: 'opus', label: 'Claude Opus（耗额度）', about: '比 Sonnet 强，适合最难的判断和又长又复杂的活，但很耗额度，小事不要给它' }],
    summaryModel: 'haiku',

    async status(force = false) {
      if (limit && Date.now() >= limit.resetsAt) limit = null;
      if (force || !cached || Date.now() - cached.at > STATUS_TTL_MS) cached = { at: Date.now(), value: await authStatus() };
      if (cached.value.state === 'online' && limit) {
        return { state: 'limited', detail: 'Claude 额度已用完', resetsAt: limit.resetsAt, usage };
      }
      return { ...cached.value, usage };
    },

    async login() {
      if (!cli()) throw new AdapterError('offline', '没有找到 Claude Code 命令行程序');
      await new Promise((resolve, reject) => {
        const p = start(['auth', 'login', '--claudeai']);
        const timer = setTimeout(() => p.kill(), 5 * 60_000);
        p.on('error', reject);
        p.on('close', () => { clearTimeout(timer); resolve(); });
      });
      cached = null;
    },

    async generate({ system, prompt, files = [], model, signal, web = false, work = null, onDelta, onRetry, onSearch, onWork }) {
      const st = await this.status();
      if (st.state !== 'online') throw new AdapterError(st.state, st.detail);
      if (signal?.aborted) throw new AdapterError('aborted', '已中断');

      return new Promise((resolve, reject) => {
        // --bare must not be used here: it ignores the subscription login.
        const input = files.length ? ['--input-format', 'stream-json'] : [];
        // Reading and searching the web is all a member can do. While a file is
        // attached it can only search, so a web page can't make it pass the file on.
        const tools = !web ? '' : files.length || /\n附件「/.test(prompt) ? 'WebSearch' : 'WebSearch,WebFetch';
        const limits = work ? workArgs(work, web) : ['--safe-mode', '--tools', tools, ...(tools ? ['--allowedTools', tools, '--disallowedTools', LOCAL.join(',')] : [])];
        const p = start(['-p', ...input, '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
          '--strict-mcp-config', ...limits, '--no-session-persistence',
          '--model', model || 'sonnet', '--system-prompt', system], work?.dir);
        let text = '';
        const pages = new Map(); // address -> title, of what was looked up
        let searched = false;
        let result = null;
        let failure = null;
        let stderr = '';
        let timer;

        const stop = (error) => { failure ??= error; endTree(p, !!work); };
        const onAbort = () => stop(new AdapterError('aborted', '已中断'));
        const alive = () => {
          clearTimeout(timer);
          timer = setTimeout(() => stop(new AdapterError('failed', 'Claude 长时间没有响应')), work ? WORK_SILENCE_MS : SILENCE_LIMIT_MS);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        alive();

        lines(p.stdout, (line) => {
          alive();
          let e;
          try { e = JSON.parse(line); } catch { return; }
          if (e.type === 'system' && e.subtype === 'init' && e.apiKeySource && e.apiKeySource !== 'none') {
            stop(new AdapterError('offline', '检测到 API key，为避免 API 计费已停止调用'));
          } else if (e.type === 'system' && e.subtype === 'api_retry') {
            onRetry?.();
            // The CLI would go on for minutes; the user should hear about it sooner.
            if (e.attempt > MAX_RETRIES) stop(new AdapterError('failed', e.error_status ? 'Claude 的服务器现在有问题，请稍后再试' : '连不上 Claude，请检查网络'));
          } else if (e.type === 'stream_event' && e.event?.type === 'content_block_start') {
            if (/^Web/.test(e.event.content_block?.name)) { searched = true; onSearch?.(); }
            else if (e.event.content_block?.type === 'text' && text) { text += '\n\n'; onDelta?.('\n\n'); }
          } else if (e.type === 'assistant' && work) {
            for (const c of e.message?.content ?? []) if (c.type === 'tool_use' && !/^Web/.test(c.name)) onWork?.(doing(c));
          } else if (e.type === 'user' && searched) {
            for (const c of [].concat(e.message?.content ?? [])) for (const [title, url] of foundPages(c)) if (pages.size < 3) pages.set(url, title);
          } else if (e.type === 'stream_event' && e.event?.delta?.type === 'text_delta') {
            text += e.event.delta.text;
            onDelta?.(e.event.delta.text);
          } else if (e.type === 'rate_limit_event' && e.rate_limit_info) {
            noteRateLimit(e.rate_limit_info);
          } else if (e.type === 'result') {
            result = e;
          }
        });
        p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
        p.stdin.on('error', () => {}); // the process can exit before it reads the prompt
        p.on('error', (e) => { failure ??= new AdapterError('offline', `无法启动 Claude Code：${e.message}`); });
        p.on('close', () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (failure) return reject(failure);
          if (!result || result.is_error) {
            const why = String(result?.result || stderr.trim() || 'Claude Code 意外退出').slice(0, 300);
            if (limit || /usage limit|limit reached|hit your limit/i.test(why)) {
              limit ??= { resetsAt: Date.now() + 60 * 60_000 };
              return reject(new AdapterError('limited', 'Claude 额度已用完'));
            }
            cached = null; // it may be a sign-in problem, so check again next time
            return reject(new AdapterError('failed', why));
          }
          const u = result.usage ?? {};
          const answer = (work ? (text.match(/<plan>[\s\S]*?<\/plan>/)?.[0] ?? '') + (result.result || text.replace(/<plan>[\s\S]*?<\/plan>/, '')) : searched ? text : result.result || text).trim();
          // The user should be able to check what was found, even if the AI left it out.
          const links = answer && !/https?:\/\//.test(answer) && [...pages].map(([url, title]) => `[${title}](${url})`);
          resolve({
            text: answer, ...(links?.length && { sources: links.join('、') }),
            tokensIn: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
            tokensOut: u.output_tokens ?? 0,
          });
        });
        if (!files.length) return p.stdin.end(prompt);
        const content = files.map(({ mime, data, name }) => ({
          type: mime === 'application/pdf' ? 'document' : 'image',
          source: { type: 'base64', media_type: mime, data: data.toString('base64') },
          ...(mime === 'application/pdf' && { title: name }),
        }));
        p.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content: [...content, { type: 'text', text: prompt }] } })}\n`);
      });
    },
  };
}
