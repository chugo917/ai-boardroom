import { ANYONE, STANCE_RULE } from './talk.js';

// What the user says goes to one AI first, the lead. It answers small things alone
// and otherwise opens a discussion (talk.js), which it also closes. When something
// is to be made, the lead then breaks the goal into steps, hands out work in
// the chat, reads what comes back and decides what is next, until the goal is
// reached. Each of its messages ends with a small tag that says who goes on.

const PLAN = /\s*<plan>([\s\S]*?)<\/plan>\s*/g;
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

export function leadInstructions({ turn, limit, team, mixed, workers, plan, took, handed, talk, discuss: asked }, me) {
  const others = team.filter((n) => n !== me);
  const left = limit - turn;
  const count = `这是第 ${turn} 次发言，最多 ${limit} 次，每个人说一次都算一次。`;
  const verdict = [
    '收尾是讨论的结论，全部不超过 160 字，每项一行，开头的几个字照写，不加标题和列表符号：',
    '（第一行）一句话的结论，有明确的立场，不要“看情况”',
    '理由：最硬的一两条',
    '同意：大家一致的地方',
    '还在争：谁不同意什么、为什么。按他的原意写，他没松口就不要说成谈拢了。真的没有分歧才省掉这一行',
    '要你决定：一个只有用户能回答、会改变结论的问题。没有就省掉这一行',
  ].join('\n');
  const report = `做完后的收尾是写给用户的短汇报，让他不看前面也明白。第一行用一句话说做成了什么，不加标题。${workers ? '接着说打开哪个文件、怎么用。' : '接着给出完整成果，不要让用户去前面的消息里拼。'}然后每项一行，没有就省掉：“还差什么：”、“要你决定：”、“下一步：”（只提一个最值得做的）。`;
  if (left < 2) {
    return [
      `你（${me}）开的头，现在由你收尾。发言次数快用完了，不能再叫别人。`,
      plan ? `你们的计划：\n${planText(plan)}\n对照用户的目标，如实说做到了哪一步。` : '看完别人的话，比较谁的理由更硬，自己拍板。别人说得对就改主意，不要和稀泥。',
      plan ? report : verdict,
      '最后另起一行，只能写下面一种：',
      `${TAG}${DONE}</next>  有结论了，或目标已经达到`,
      plan && `${TAG}${UNFINISHED}</next>  还有没做完的，用户可以让你们接着做`,
      talk && STANCE_RULE,
    ].filter(Boolean).join('\n');
  }
  const work = [
    plan ? `- 现在的计划在下面。有进展或要改就在开头重写一遍，做好的打 x：\n<plan>\n${planText(plan)}\n</plan>`
      : '- 先在消息最开头写计划，2 到 6 步，每步一行，写明谁做、为什么是他、怎样算做好：\n<plan>\n[ ] 做什么（谁，为什么是他）：怎样算做好\n</plan>',
    `- 按“群里的成员”里写的型号和能做的事来分工：谁更合适就给谁，别自己全包，也别把难的推理交给轻量型号。不能写文件的人也能出选题、写文案、列要点、挑错，写在群里，由能写文件的人放进去。计划每步写明给谁，以及一句为什么是他。${workers ? `只有 ${workers.join('、')} 能写文件，成果写进文件，不贴在群里。` : ''}`,
    '- 像在群里跟同事说话一样派活：用 @名字 说清要他做什么、做到什么样。每人一件具体的事，他怎么做由他自己决定。互不依赖的可以一次派给几位，要等别人结果的下一轮再派。你自己也可以做一部分。',
    '- 别人汇报后，先看他做得对不对。不行就点名退回，说清哪里要改；他有更好的建议就采纳；可以了就派下一步。同一个做法两次都不行，就换方法或换人。',
    `- 写出来的东西要由没写它的人检查过，才能算完成。你自己改过文件，就先叫人复查，等他说通过再收尾。${mixed ? '尽量给别家公司的 AI 检查，这样更容易发现盲点。' : ''}`,
    '- 缺的信息会让整件事做错时，先只问用户最关键的一两个；其他的自己合理假设，写明假设，接着做。',
    '- 除了收尾，每条消息不超过 150 字，不复述别人的话，也不把文件内容在群里再列一遍。',
    handed < MAX_HANDOVERS && plan && '- 你发现别人带会更好，就说明原因、进度和没做完的事，把带头交给他。不要因为麻烦就推掉。',
    `- ${report}`,
  ];
  const tags = {
    work: `${TAG}名字、名字</next>  你派了活的人，做完会回到你这里${left > 1 ? `，这一轮最多 ${Math.min(left - 1, others.length)} 位` : ''}`,
    hand: handed < MAX_HANDOVERS && plan && `${TAG}${HAND}：名字</next>  由他接着带头`,
    user: `${TAG}${USER}</next>  派活前必须先问用户，要等他回答`,
    done: `${TAG}${DONE}</next>  有结论了、做完了，或者直接回答了`,
  };
  const head = `群里还有${others.join('、')}。用户把你们放在一起，是要你们自己讨论、自己分工，不是听一个 AI 说话。`;
  const ending = '最后必须另起一行，写谁接着说，只能是下面一种：';
  if (plan || took) {
    return [`这件事由你（${me}）开头和收尾。${head}`, took && `${took} 刚把带头交给你，原因和进度在最近的消息里。接着往下做，不要重头再来。`,
      '用户要你们做出东西，你带头：', ...work, count, ending, tags.work, tags.hand, tags.user, tags.done].filter(Boolean).join('\n');
  }
  if (talk) {
    return [`这件事由你（${me}）开头和收尾。${head}`,
      talk.more ? '你们正在讨论，又轮到你：' : '讨论到这里为止，不再叫人发表看法。比较谁的理由更硬，自己拍板：',
      '- 先回应最有力的反对意见：他对就明说你改主意了，不对就说为什么，让他再回应你。不要和稀泥。',
      talk.more && `- ${talk.mayEnd ? '还有要紧的分歧' : '现在还不是下结论的时候。说完你的回应，把话交给别人'}${talk.unheard.length ? `${talk.mayEnd ? '，或' : '。'}还有人没说过话（${talk.unheard.join('、')}）` : ''}${talk.mayEnd ? '，就接着讨论：' : '。'}不超过 120 字，不用标题和列表，可以点名谁来回应。`,
      ...(!talk.mayEnd ? [] : talk.make ? [`- ${talk.more ? '谈拢了，' : ''}就把谈定的做法变成计划，马上分工开始做。计划后面的第一句先交代别人的意见你采纳了哪条、没采纳哪条、为什么，不能装作没看见：`, ...work] : [`- ${talk.more ? '谈拢了（没有新的理由了）就收尾。' : ''}${verdict}`]),
      count, ending,
      talk.more && `${TAG}讨论</next>  接着讨论，谁接都可以；想听某一位就把“讨论”换成他的名字，这时不要写计划`,
      talk.mayEnd && talk.make && tags.work, talk.mayEnd && `${TAG}${DONE}</next>  ${talk.make ? '已经做完了' : '有结论了'}`,
      STANCE_RULE,
    ].filter(Boolean).join('\n');
  }
  const open = '你先开个头：说你自己的立场和理由，不超过 120 字，不用标题和列表。想法行不通，或有明显更好的做法，第一句就说出来。缺用户的信息就按最可能的情况假设，写明假设，不要反问了就停下。不用给完整答案，接下来大家会自己接话、反驳、补充，谈拢了再由你收尾。';
  return [`这件事由你（${me}）开头和收尾。${head}`,
    ...(asked ? [`用户点了按钮，要你们把刚才说的再讨论一轮。换个角度，不要重复说过的话。${open}`]
      : ['先在心里判断用户要的是哪一种，不要在消息里说出是第几种：',
        '一、打招呼、闲聊，或只有一个标准答案、一句话就能答完的事实：你直接回答，不叫别人。',
        `二、要建议、问怎么做或哪个好、要拿主意、说了一个想法或目标：大家讨论。你觉得自己能答全也一样。${open}`,
        '三、要你们做出东西（“帮我写”“做一个”），而做法还没有一起谈过：也是先讨论，再动手。开头方式和第二种一样，说你打算怎么做、最拿不准的是什么，先不要做。',
        '四、做法已经谈定，用户说“去做”；或者是改一处小地方这样的小活：不再讨论，你马上带头做。', ...work]),
    count, ending,
    `${TAG}讨论</next>  第二种，大家接着说`,
    !asked && `${TAG}讨论后动手</next>  第三种，谈定做法后由你分工`,
    !asked && tags.work, !asked && tags.user, !asked && tags.done,
  ].filter(Boolean).join('\n');
}

/** Splits a lead's reply, which may still be arriving, into plan, text and what is next. */
export function readLead(raw) {
  const plan = ([...raw.matchAll(PLAN)].at(-1)?.[1] ?? '').split('\n') // it may rewrite the plan while it works; the last one counts
    .map((l) => l.match(/^\s*(?:[-*]|\d+[.、])?\s*\[\s*([xX✓]?)\s*\]\s*(.+)$/)).filter(Boolean)
    .slice(0, 8).map((m) => ({ text: m[2].trim().slice(0, 120), done: !!m[1] }));
  const rest = raw.replace(PLAN, '\n\n').replace(/<(p(l(a(n(>[\s\S]*)?)?)?)?)?$/, ''); // the end: a plan that is still arriving
  const at = rest.indexOf(TAG);
  const text = (at < 0 ? rest.replace(/<(n(e(x(t)?)?)?)?$/, '') : rest.slice(0, at)).trim();
  const next = at < 0 ? DONE : rest.slice(at + TAG.length).split('<')[0].trim();
  const hand = next.startsWith(HAND);
  const names = (hand ? next.slice(HAND.length) : next).split(/[、,，：:\n]/).map((n) => n.trim().replace(/^@/, '')).filter(Boolean);
  const discuss = next.startsWith('讨论') || next === ANYONE;
  return { plan: plan.length ? plan : null, text, names: discuss ? [] : names, hand, discuss, make: next === '讨论后动手', user: next === USER, unfinished: next === UNFINISHED };
}
