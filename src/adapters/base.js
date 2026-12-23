/**
 * An adapter connects one kind of AI to the chat. To add a model, write an
 * object with this shape and register it in index.js:
 *
 *   id, label      strings
 *   models         [{ id, label }], first one is the default
 *   summaryModel   model used for context summaries, or null if it can't summarise
 *   company        who makes the AI, so a check can go to another company's AI
 *   scripted       optional, true if this is not a real AI
 *   status(force)  -> { state: 'online' | 'limited' | 'offline', detail, resetsAt?, usage? }
 *   generate({ system, prompt, files, lead, model, signal, onDelta, onRetry }) -> { text, tokensIn, tokensOut, model? }
 *   login()        optional, starts the official sign-in flow
 *   setKey(key)    optional, checks and stores the user's own key
 *
 * `files` are PDFs and images as { name, mime, data }. An adapter that can't send
 * them throws. `reads` and `free` tell the lead what a member can do and what it costs.
 * `lead` is only a hint for scripted members; the prompt has it too.
 * `onRetry` tells the user that a busy service is tried again; `model` in the reply
 * is the label of the model that answered, if it can differ from the one asked for.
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
