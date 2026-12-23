// The first AI in a task writes how the work is split as a small JSON block at
// the start of its reply. This file defines and reads that block.

export const PLAN_START = '<plan>';
export const PLAN_END = '</plan>';
const RESULT = '<result>';
const REDO = '要改';

/** How a check of files ends. */
export const RESULT_RULE = `最后另起一行写检查结果，只能是下面一种：\n${RESULT}通过</result>\n${RESULT}${REDO}</result>`;

/** Splits the reply of a check, which may still be arriving, into text and result. */
export function readResult(raw) {
  const at = raw.indexOf(RESULT);
  if (at < 0) return { text: raw.replace(/<(r(e(s(u(l(t)?)?)?)?)?)?$/, '').trim(), redo: false };
  return { text: raw.slice(0, at).trim(), redo: raw.slice(at + RESULT.length).trimStart().startsWith(REDO) };
}

export function planInstructions({ limit, team, companies, workers }, me) {
  return [
    `用户把这件事交给你们几位（${team.join('、')}），由你们自己分工。你是第一个，请先决定怎么分。连你这次在内，最多 ${limit} 次发言，越少越省用户的额度。`,
    '- 一个人就能说清的问题、闲聊，或缺少关键信息需要先问用户时，只安排你自己。',
    '- 用户要的是能拿去用的成果时（方案、文档、评审、重要决定），至少再安排一个人检查。内容多或需要不同角度时，再把工作拆给几个人。',
    '- 用户问“你们”怎么看，或要大家都说时，安排每位成员各说自己的看法，最后一位再给出综合结论。',
    '- 每个人做不同的部分，不重复。人选没有固定角色，按这次任务来定。',
    '- 只要分给了别人，最后一步必须是检查：由没有做过其他部分的人独立找错、改正，并把各部分合成一份完整的成果。',
    workers && `- 只有 ${workers.join('、')} 能在工作文件夹里写文件，要写或改文件的部分只能给他们。检查的人不能写文件也没关系：他提出问题，写的人会改，改完再检查，直到通过。你自己能写文件时，这次就动手把东西做出来，不要只写计划。`,
    workers && '- 在第一项里加 "done"，用 60 字以内写明做到什么样算完成。用户说过标准就照用户的，没说就按他的目的来定，要能检查。',
    companies && `- 成员来自不同公司：${companies}。检查优先交给和主要作者不同公司的 AI，这样更容易发现盲点。`,
    '- files 写这个人必须看原文的附件名。不需要就不写，因为每多给一个人看都要再花一次额度。',
    '开头严格按这个格式写分工，每个 do 不超过 20 字，然后换行写正文：',
    `${PLAN_START}[{"who":"${me}","do":"你自己做的部分"},{"who":"成员名","do":"他做的部分","files":["附件名"]},{"who":"成员名","do":"重点检查什么","check":true}]${PLAN_END}`,
    '正文直接完成你自己的那一部分，不要复述分工，也不要替别人做。',
  ].filter(Boolean).join('\n');
}

/**
 * Reads the block and makes sure it is one the app can run: known members, no
 * more than `limit` steps, and a last step that is an independent check.
 * Returns null if there is no usable plan.
 */
export function parsePlan(raw, { team, first, limit }) {
  const start = raw.indexOf(PLAN_START);
  const end = raw.indexOf(PLAN_END, start);
  if (start < 0 || end < 0) return null;
  let items;
  try { items = JSON.parse(raw.slice(start + PLAN_START.length, end)); } catch { return null; }
  if (!Array.isArray(items) || !items.length) return null;

  const clean = (x) => ({
    member: team.find((m) => m.name === String(x?.who ?? '').replace(/^@/, '')),
    do: String(x?.do ?? '').trim().slice(0, 60),
    done: String(x?.done ?? '').trim().slice(0, 120),
    check: !!x?.check,
    files: Array.isArray(x?.files) ? x.files.map(String) : [],
  });
  const [own, ...others] = items.map(clean);
  let rest = others.filter((x) => x.member);
  if (rest.length) {
    const checker = rest.findLast((x) => x.check) ?? rest.at(-1);
    rest = [...rest.filter((x) => x !== checker).map((x) => ({ ...x, check: false })).slice(0, Math.max(0, limit - 2)), { ...checker, check: true }];
    // Nobody checks their own work while someone else is free.
    const last = rest.at(-1);
    const worked = new Set([first.id, ...rest.slice(0, -1).map((x) => x.member.id)]);
    if (worked.has(last.member.id)) last.member = team.find((m) => !worked.has(m.id)) ?? team.find((m) => m.id !== first.id) ?? last.member;
  }
  return [{ memberId: first.id, do: own.do, done: own.done, check: false, files: null },
    ...rest.map((x) => ({ memberId: x.member.id, do: x.do || (x.check ? '检查并合成成果' : '继续完成'), check: x.check, files: x.files }))];
}
