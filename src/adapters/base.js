/**
 * An adapter connects one kind of AI to the chat. To add a model, write an
 * object with this shape and register it in index.js:
 *
 *   id, label      strings
 *   models         [{ id, label }], first one is the default
 *   summaryModel   model used for context summaries, or null if it can't summarise
 *   scripted       optional, true if this is not a real AI
 *   status(force)  -> { state: 'online' | 'limited' | 'offline', detail, resetsAt?, usage? }
 *   generate({ system, prompt, model, signal, onDelta }) -> { text, tokensIn, tokensOut }
 *   login()        optional, starts the official sign-in flow
 *
 * generate() throws AdapterError. When `signal` aborts, it throws code 'aborted'.
 */
export class AdapterError extends Error {
  /** @param {'aborted' | 'limited' | 'offline' | 'failed'} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
