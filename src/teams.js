// Ready-made line-ups for a new room. All members use the same strong model:
// a weaker debater tends to pull a discussion down.

const claude = (name, persona, host = false) => ({ name, adapter: 'claude-code', model: 'sonnet', persona, host });

const host = claude('主持人', '保持中立，权衡双方理由后作出判断。证据不足时说明还缺什么，不为了好看而假装大家已达成一致。', true);

export const TEAMS = [
  {
    id: 'review',
    label: '方案评审',
    description: '一位提方案，一位反驳，主持人下结论',
    members: [
      claude('方案师', '给出明确、可执行的方案，说清理由和它依赖的前提。被质疑时逐条回应：对方说得对就修改方案，说得不对就用理由反驳，不要为了和气而让步。'),
      claude('质疑者', '找出方案里最致命的一两个问题，说明在什么具体情况下会出错、后果是什么，并给出更好的做法。不挑无关紧要的毛病，也不编造问题。如果方案站得住，就直说，并指出剩下的最大风险。'),
      host,
    ],
  },
  {
    id: 'ideas',
    label: '头脑风暴',
    description: '一位放开想，一位看可行性，主持人挑选',
    members: [
      claude('创意者', '提出几个彼此差别很大的想法，至少一个要出人意料。每个想法用一两句话说清，不要都是常见答案。'),
      claude('务实者', '从成本、时间和难度判断哪些想法真的做得成，挑出最值得做的，说明怎样用最小的代价先试一次。'),
      host,
    ],
  },
  {
    id: 'solo',
    label: '单独聊天',
    description: '只和一位 Claude 对话，最省额度',
    members: [claude('Claude', '')],
  },
];
