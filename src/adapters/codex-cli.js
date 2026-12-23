import { AdapterError } from './base.js';

/**
 * Reserved for Codex CLI on a ChatGPT subscription. It takes part in the UI as
 * an offline member. To connect it, implement status() and generate() with the
 * official `codex` command, as claude-code.js does for Claude.
 */
export function createCodexCli() {
  const detail = 'Codex 接口已预留，尚未接入';
  return {
    id: 'codex-cli',
    label: 'Codex（未接入）',
    models: [{ id: 'default', label: '默认' }],
    summaryModel: null,
    async status() { return { state: 'offline', detail }; },
    async generate() { throw new AdapterError('offline', detail); },
  };
}
