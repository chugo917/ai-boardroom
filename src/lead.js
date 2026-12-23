// A task has one lead. The lead breaks the goal into steps, hands out work in
// the chat, reads what comes back and decides what is next, until the goal is
// reached. Each of its messages ends with a small tag that says who goes on.

const PLAN = /^\s*<plan>([\s\S]*?)<\/plan>\s*/;
const TAG = '<next>';
const DONE = '完成';
const UNFINISHED = '没做完';
const USER = '用户';
const HAND = '换人带头';
const RESULT = '<result>';
const REDO = '要改';
export const MAX_HANDOVERS = 2;

/** How a check of files ends. */
export const RESULT_RULE = `最后另起一行写检查结果，只能是下面一种：\n${RESULT}通过</result>\n${RESULT}${REDO}</result>`;

/** Splits the reply of a check, which may still be arriving, into text and result. */
export function readResult(raw) {
  const at = raw.indexOf(RESULT);
  if (at < 0) return { text: raw.replace(/<(r(e(s(u(l(t)?)?)?)?)?)?$/, '').trim(), redo: false };
  return { text: raw.slice(0, at).trim(), redo: raw.slice(at + RESULT.length).trimStart().startsWith(REDO) };
}

/** The plan as the lead and the others read it. */
export const planText = (plan) => plan.map((s) => `[${s.done ? 'x' : ' '}] ${s.text}`).join('\n');

export function leadInstructions({ turn, limit, team, abilities, mixed, workers, plan, took, handed, discuss: asked }, me) {
  const others = team.filter((n) => n !== me);
  const left = limit - turn;
  const count = `这是第 ${turn} 次发言，最多 ${limit} 次，每个人说一次都算一次。${left > 1 ? `这一轮最多叫 ${Math.min(left - 1, others.length)} 位。` : ''}`;
  const verdict = '讨论的结论：第一行用一句话说出结论，不加标题，要有明确的立场，不要“看情况”。再用两三句说最硬的理由；还有分歧就说谁不同意、为什么。全部不超过 150 字。';
  const report = [
    `做完后的收尾是写给用户的短汇报，让他不看前面也明白。第一行用一句话说做成了什么，不加标题。${workers ? '接着说打开哪个文件、怎么用。' : '接着给出完整成果，不要让用户去前面的消息里拼。'}再列“还差什么”和“要你决定什么”，没有就不写。最后只提一个最值得做的下一步。`,
  ];
  if (left < 2) {
    return [
      `你（${me}）开的头，现在由你收尾。发言次数快用完了，不能再叫别人。`,
      plan ? `你们的计划：\n${planText(plan)}\n对照用户的目标，如实说做到了哪一步。` : '看完别人的话，比较谁的理由更硬，自己拍板。别人说得对就改主意，不要和稀泥。',
      plan ? report[0] : verdict,
      '最后另起一行，只能写下面一种：',
      `${TAG}${DONE}</next>  有结论了，或目标已经达到`,
      plan && `${TAG}${UNFINISHED}</next>  还有没做完的，用户可以让你们接着做`,
    ].filter(Boolean).join('\n');
  }
  const discuss = [
    '- 先说你自己的看法，要有立场和理由，不超过 120 字。目标行不通，或有明显更好的做法，第一句就说出来。然后用 @名字 请别人来反驳或补充，尽量叫别家公司的 AI。',
    '- 别人说完，回应最有力的那个反对意见：他对就改主意，不对就说为什么。还有要紧的分歧，就点名再问一轮；没有就给结论。',
    `- ${verdict}`,
  ];
  const work = [
    plan ? `- 现在的计划在下面。有进展或要改就在开头重写一遍，做好的打 x：\n<plan>\n${planText(plan)}\n</plan>`
      : '- 先在消息最开头写计划，2 到 6 步，每步一行，写明谁做、怎样算做好：\n<plan>\n[ ] 做什么（谁）：怎样算做好\n</plan>',
    `- 各人在这里能做的：${abilities}。没写的就是做不到。${workers ? `只有 ${workers.join('、')} 能写文件，成果写进文件，不贴在群里。` : ''}`,
    '- 像在群里跟同事说话一样派活：用 @名字 说清要他做什么、做到什么样，顺带用几个字说为什么给他。每人一件具体的事，他怎么做由他自己决定。互不依赖的可以一次派给几位，要等别人结果的下一轮再派。你自己也可以做一部分。',
    '- 别人汇报后，先看他做得对不对。不行就点名退回，说清哪里要改；他有更好的建议就采纳；可以了就派下一步。同一个做法两次都不行，就换方法或换人。',
    `- 写出来的东西要由没写它的人检查过，才能算完成。你自己改过文件，就先叫人复查，等他说通过再收尾。${mixed ? '尽量给别家公司的 AI 检查，这样更容易发现盲点。' : ''}`,
    '- 缺的信息会让整件事做错时，先只问用户最关键的一两个；其他的自己合理假设，写明假设，接着做。',
    '- 除了收尾，每条消息不超过 150 字，不复述别人的话，也不把文件内容在群里再列一遍。',
    handed < MAX_HANDOVERS && plan && '- 你发现别人带会更好，就说明原因、进度和没做完的事，把带头交给他。不要因为麻烦就推掉。',
    `- ${report[0]}`,
  ];
  return [
    `这件事由你（${me}）开头和收尾。群里还有${others.join('、')}。用户把你们放在一起，是想听到不同的想法，不是听一个 AI 说话。`,
    took && `${took} 刚把带头交给你，原因和进度在最近的消息里。接着往下做，不要重头再来。`,
    ...(plan ? ['用户要你们做出东西，你带头：', ...work]
      : turn > 1 || asked ? [asked ? '用户点了按钮，要你们把刚才说的再讨论一轮。换个角度说，不要重复说过的话，这次一定要叫别人：' : '你们正在讨论：', ...discuss]
        : ['先判断用户要的是哪一种：',
          '一、打招呼、闲聊，或只有一个标准答案、一句话就能答完的事实：你直接回答，不叫别人。',
          '二、其他的都大家讨论：要建议、问怎么做或哪个好、要拿主意、说了一个想法或目标。你觉得自己能答全也要叫别人，因为用户要的是几家的看法。', ...discuss,
          '三、明确要你们做出东西（“去做”“帮我写”“做一个”）：你带头派活。', ...work]),
    count,
    '最后必须另起一行，写谁接着说，只能是下面一种：',
    `${TAG}名字、名字</next>  你叫到的人，说完会回到你这里`,
    handed < MAX_HANDOVERS && plan && `${TAG}${HAND}：名字</next>  由他接着带头`,
    `${TAG}${USER}</next>  你问了用户，要等他回答`,
    `${TAG}${DONE}</next>  有结论了、做完了，或者直接回答了`,
  ].filter(Boolean).join('\n');
}

/** Splits a lead's reply, which may still be arriving, into plan, text and what is next. */
export function readLead(raw) {
  const block = raw.match(PLAN);
  const plan = (block?.[1] ?? '').split('\n')
    .map((l) => l.match(/^\s*(?:[-*]|\d+[.、])?\s*\[\s*([xX✓]?)\s*\]\s*(.+)$/)).filter(Boolean)
    .slice(0, 8).map((m) => ({ text: m[2].trim().slice(0, 120), done: !!m[1] }));
  let rest = block ? raw.slice(block[0].length) : raw;
  if (!block && /^\s*<(p(l(a(n(>[\s\S]*)?)?)?)?)?$/.test(raw)) rest = ''; // the plan is still arriving
  const at = rest.indexOf(TAG);
  const text = (at < 0 ? rest.replace(/<(n(e(x(t)?)?)?)?$/, '') : rest.slice(0, at)).trim();
  const next = at < 0 ? DONE : rest.slice(at + TAG.length).split('<')[0].trim();
  const hand = next.startsWith(HAND);
  const names = (hand ? next.slice(HAND.length) : next).split(/[、,，：:\n]/).map((n) => n.trim().replace(/^@/, '')).filter(Boolean);
  return { plan: plan.length ? plan : null, text, names, hand, user: next === USER, unfinished: next === UNFINISHED };
}
