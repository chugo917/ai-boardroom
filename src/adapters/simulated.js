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
    async generate({ lead, talk, signal, onDelta }) {
      const line = `【模拟】${LINES[turn++ % LINES.length]}`;
      const other = talk ? talk.opener : lead?.team.at(-1);
      const text = talk ? `${line}\n<stance>反对：${other}</stance>\n<next>谈拢了</next>`
        : !lead ? line
          : lead.turn === 1 ? `${line}\n<next>讨论</next>`
            : lead.talk?.mayEnd ? `【模拟】先做小范围试验，一周后再决定。\n理由：花钱少，错了也来得及改。\n同意：先定最小版本。\n还在争：${other} 觉得成本还是算低了。\n要你决定：你最多愿意先花多少钱？\n<stance>改主意：${other}</stance>\n<next>完成</next>`
              : `${line}\n<stance>反对：${other}</stance>\n<next>讨论</next>`;
      await wait(thinkMs, signal);
      for (const ch of text) {
        await wait(charMs, signal);
        onDelta?.(ch);
      }
      return { text, tokensIn: 0, tokensOut: 0 };
    },
  };
}
