import path from 'node:path';
import { createClaudeCode } from './claude-code.js';
import { createCodexCli } from './codex-cli.js';
import { createGemini } from './gemini.js';
import { createSimulated } from './simulated.js';

/** Every AI the app can use, by id. Add new ones here. */
export function createAdapters({ cwd, dataDir }) {
  const list = [createClaudeCode({ cwd }), createCodexCli({ cwd }), createGemini({ keyFile: path.join(dataDir, 'gemini-key.txt') }), createSimulated()];
  return new Map(list.map((a) => [a.id, a]));
}
