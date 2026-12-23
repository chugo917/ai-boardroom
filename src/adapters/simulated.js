import { AdapterError } from './base.js';

const LINES = [
  '我先提一个疑问：这件事最容易出问题的前提是什么？建议先验证它，再往下做。',
  '我不完全同意上一位的看法。先做小范围试验，风险会低很多。',
  '成本和维护时间也要算进去，不能只看功能。\n\n- 先定最小版本\n- 再根据结果调整',
];

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const abort = () => { clearTimeout(t); reject(new AdapterError('aborted', '已中断')); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
});

/** A scripted member for trying the app out without using any quota. */
export function createSimulated({ thinkMs = 700, charMs = 25 } = {}) {
  let turn = 0;
  return {
    id: 'simulated',
    label: '模拟成员（不用额度）',
    models: [{ id: 'script', label: '固定台词' }],
    summaryModel: null,
    scripted: true,
    async status() { return { state: 'online', detail: '固定台词，不是真实 AI' }; },
    async generate({ plan, signal, onDelta }) {
      const steps = plan?.team.slice(0, plan.limit).map((who, i, all) =>
        ({ who, do: i === 0 ? '列出要点' : i === all.length - 1 ? '检查遗漏和错误' : '估算成本', check: i > 0 && i === all.length - 1 }));
      const text = `${steps ? `<plan>${JSON.stringify(steps)}</plan>\n` : ''}【模拟】${LINES[turn++ % LINES.length]}`;
      await wait(thinkMs, signal);
      for (const ch of text) {
        await wait(charMs, signal);
        onDelta?.(ch);
      }
      return { text, tokensIn: 0, tokensOut: 0 };
    },
  };
}
