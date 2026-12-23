// Decides what each AI is sent: a rolling summary plus the latest messages,
// never the full history.

export const KEEP_RECENT = 6;
const MAX_MESSAGES = 16;
const MAX_CHARS = 8000;

const transcript = (messages) => messages.map((m) => `[${m.authorName}]\n${m.text}`).join('\n\n');

export function buildRequest({ room, member, members, recent, isFinal }) {
  const others = members.filter((m) => m.id !== member.id && m.enabled).map((m) => m.name);
  const system = [
    `你是聊天室「${room.name}」里的 AI 成员「${member.name}」。`,
    `其他成员：用户${others.length ? `、${others.join('、')}` : ''}。`,
    member.persona && `你的角色：${member.persona}`,
    `今天是 ${new Date().toLocaleDateString('zh-CN')}。你不能上网，也看不到用户的文件。不确定的事实要说明不确定。`,
    '发言规则：',
    '- 直接说内容，不要在开头写自己的名字，也不要替别人发言。',
    '- 第一句就说你的观点。针对具体论点回应，并说出是谁的论点。',
    '- 不同意就明确反驳并说明理由。只有理由真的说服你时才改变立场，不要附和。',
    '- 不要复述已有内容，只说新的信息。默认 200 字以内，用户要求详细时除外。',
    '- 用户只是闲聊或问简单问题时，简短直接地回答，不必展开讨论。',
    '- 使用用户的语言，像同事聊天一样说话。可以用简单的 Markdown。确实需要某位成员回应时，才写 @成员名。',
  ].filter(Boolean).join('\n');

  const prompt = [
    room.summary && `此前讨论的摘要：\n${room.summary}`,
    `最近的消息：\n${transcript(recent) || '（还没有消息）'}`,
    isFinal
      ? `现在轮到你（${member.name}）发言。请为这次讨论下结论：先用一句话给出明确的结论，再列出关键理由、仍有的分歧（没有就不写）和用户接下来该做的具体步骤。不要逐个复述每个人说了什么。`
      : `现在轮到你（${member.name}）发言。`,
  ].filter(Boolean).join('\n\n---\n\n');

  return { system, prompt };
}

export function needsSummary(messages) {
  if (messages.length <= KEEP_RECENT) return false;
  return messages.length > MAX_MESSAGES || messages.reduce((n, m) => n + m.text.length, 0) > MAX_CHARS;
}

export function summaryRequest(oldSummary, messages) {
  return {
    system: '你负责压缩群聊记录。只输出摘要本身，不要评论。',
    prompt: [
      oldSummary && `已有摘要：\n${oldSummary}`,
      `新增消息：\n${transcript(messages)}`,
      '把以上内容合并成一份不超过 500 字的摘要。保留：用户的目标和要求、已达成的结论、各成员的主要观点和分歧、未解决的问题。',
    ].filter(Boolean).join('\n\n---\n\n'),
  };
}

/** Used when no member of the room can write a summary. */
export function plainSummary(oldSummary, messages) {
  const added = messages.map((m) => `${m.authorName}：${m.text.replace(/\s+/g, ' ').slice(0, 80)}`).join('\n');
  return `${oldSummary}\n${added}`.trim().slice(-2000);
}
