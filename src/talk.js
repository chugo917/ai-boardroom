// The discussion: nobody assigns turns. Everyone sees what was said and ends a
// message with a small tag that says who should go on, or that they agree.
// The one who opened it also closes it, see lead.js.

const TAG = '<next>';
export const ANYONE = '谁都行';
const AGREED = '谈拢了';
const STANCE = '<stance>';
const STANCES = ['反对', '同意', '补充', '改主意'];
export const STANCE_RULE = `在它前面单独一行，写你对谁是什么态度，只能是下面一种，名字换成真的成员名。主张换一种做法就是反对，哪怕你认同他的一部分；补充只用在方向相同的时候。照实写，不要客气：
${STANCE}反对：名字</stance>
${STANCE}同意：名字</stance>
${STANCE}补充：名字</stance>
${STANCE}改主意：名字</stance>  你被他说服，改了自己先前的看法`;

/** Takes the stance out of a reply, which may still be arriving: { raw, stance: { kind, to } or null }. */
export function readStance(raw) {
  const m = raw.match(/<stance>\s*@?([^：:<]+?)\s*[：:]\s*@?([^<\n]+?)\s*<\/stance>/);
  const at = raw.lastIndexOf('<');
  const whole = at >= 0 && STANCE.startsWith(raw.slice(at)) ? raw.slice(0, at) : raw;
  return { raw: whole.replace(/\s*<stance>[\s\S]*?(?:<\/stance>|$)/g, ''), stance: m && STANCES.includes(m[1]) ? { kind: m[1], to: m[2] } : null };
}

export const RESERVED = [ANYONE, AGREED, '讨论', '讨论后动手'];

export function talkInstructions({ team, companies, opener, make, unheard, turn, limit }, me) {
  const others = team.filter((n) => n !== me);
  const first = unheard.includes(me);
  const waiting = unheard.filter((n) => n !== me);
  return [
    `你们几个在自己讨论用户说的事，用户在旁边看着，现在你（${me}）接话。在场的还有${others.join('、')}${companies ? `（${companies}）` : ''}。${opener} 开的头，最后由他收尾。`,
    make && '用户要你们做出东西。现在先把做法谈定：做成什么样、怎么做、最容易出错的是哪里、谁适合做哪一块。谈定后再动手。',
    '- 接着上面的话说，回应具体某个人的某个说法，用 @名字。说他想错的、没想到的，或者更好的做法，给出最硬的理由。',
    `- ${first ? '这是你第一次说话，要带来一个别人没说过的角度：想错的地方、漏掉的风险，或更好的做法。不能只说同意。' : '别人反驳了你，他对就明说你改主意了，不对就说为什么。'}`,
    '- 不要重复已经说过的，不要为了反对而反对，也不要为了和气而同意。',
    '- 缺用户的信息时，先按最可能的情况假设，写明假设，接着谈。不要停下来问用户。',
    '- 像在群里说话，不超过 120 字，不用标题和列表。',
    waiting.length > 0 && `- 还没说过话的：${waiting.join('、')}。`,
    `- 这是第 ${turn} 次发言，最多 ${limit} 次。`,
    '最后一行写谁接着说，只能是下面一种：',
    `${TAG}成员名</next>  你想听他回应（${others.join('、')}）`,
    `${TAG}${ANYONE}</next>  还没谈完，谁接都可以`,
    !first && `${TAG}${AGREED}</next>  你接受现在的做法，没有新的理由了。没有新东西要说时，就只写这一行`,
    STANCE_RULE,
  ].filter(Boolean).join('\n');
}

/** Splits a reply, which may still be arriving, into its text and the tag. */
export function readTalk(raw) {
  const at = raw.indexOf(TAG);
  if (at < 0) return { text: raw.replace(/<(n(e(x(t)?)?)?)?$/, '').trim(), next: null, agreed: false };
  const next = raw.slice(at + TAG.length).split('<')[0].trim().replace(/^@/, '');
  return { text: raw.slice(0, at).trim(), next, agreed: next === AGREED };
}
