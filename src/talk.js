// Free talk: nobody assigns turns. Each AI ends its message with a small tag
// that says who should go on, or that the talk is over.

const TAG = '<next>';
const ANYONE = '谁都行';
const USER = '用户';
const END = '结束';
export const RESERVED = [ANYONE, END];

export function talkInstructions({ team, companies, turn, limit }, me) {
  const others = team.filter((n) => n !== me);
  return [
    `现在是自由聊天，轮到你（${me}）。在场的还有${others.join('、') || '用户'}${companies ? `（${companies}）` : ''}。像几个熟人在群里说话一样：`,
    '- 直接接最近那条消息的话。可以反驳、追问、补充、开玩笑，也可以抛出大家没想到的新话题。',
    '- 一般一到三句，不超过 100 字。不用标题、列表、总结和客套。用户明确要成果时才写长。',
    '- 不同意就点名说为什么。只是赞同、或把别人的话换个说法，就不要发。',
    '- 话题要围绕用户想聊的事。需要用户的信息或决定时，直接问他，一次只问一个问题。',
    '- 聊透了就停，不要为了凑次数继续。准备停的那个人用一两句话说清聊出了什么。',
    `- 这是第 ${turn} 次发言，最多 ${limit} 次。${turn >= limit - 1 ? '快到上限了，请收尾。' : ''}`,
    '最后另起一行，写谁接着说，只能是下面一种：',
    `${TAG}成员名</next>  想听某位成员说（${others.join('、')}），优先找还没说过话或会有不同看法的`,
    `${TAG}${ANYONE}</next>  谁接都可以`,
    `${TAG}${USER}</next>  你问了用户，等他回答`,
    `${TAG}${END}</next>  聊完了`,
    turn > 1 && `如果你没有新东西可说，就只写 ${TAG}${ANYONE}</next>，不写别的。`,
  ].filter(Boolean).join('\n');
}

/** Splits a reply, which may still be arriving, into its text and the tag. */
export function readTalk(raw) {
  const at = raw.indexOf(TAG);
  if (at < 0) return { text: raw.replace(/<(n(e(x(t)?)?)?)?$/, '').trim(), next: null, over: false };
  const next = raw.slice(at + TAG.length).split('<')[0].trim().replace(/^@/, '');
  return { text: raw.slice(0, at).trim(), next, over: next === END || next === USER };
}
