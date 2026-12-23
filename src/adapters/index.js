import { createClaudeCode } from './claude-code.js';
import { createCodexCli } from './codex-cli.js';
import { createSimulated } from './simulated.js';

/** Every AI the app can use, by id. Add new ones here. */
export function createAdapters({ cwd }) {
  const list = [createClaudeCode({ cwd }), createCodexCli(), createSimulated()];
  return new Map(list.map((a) => [a.id, a]));
}
