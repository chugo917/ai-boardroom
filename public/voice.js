// Speech to text with the browser's own recognition (free, no key). Unless the
// browser has an offline Chinese model, the audio goes to the browser maker's
// online service, so the app asks before the first use.

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;

const ERRORS = {
  'not-allowed': '没有麦克风权限。请点地址栏或窗口标题栏上的权限图标，允许使用麦克风。',
  'service-not-allowed': '浏览器禁用了语音识别，请检查浏览器和 Windows 的语音设置。',
  'audio-capture': '没有找到麦克风，请检查是否已连接。',
  network: '连不上语音识别服务，请检查网络。',
  'language-not-supported': '这个浏览器不支持中文语音识别。',
};

export const voiceSupported = !!Recognition;

const options = { langs: ['zh-CN'], processLocally: true };
/** True if Chinese can be recognised without sending audio anywhere. */
export async function voiceIsLocal() {
  try { return (await Recognition.available(options)) === 'available'; } catch { return false; }
}

/**
 * Listens until stop(). onText(text) gets everything heard so far, including
 * words that may still change. onEnd(message) is called once, with an error
 * message or ''.
 */
export function listen({ local, onText, onEnd }) {
  const r = new Recognition();
  Object.assign(r, { lang: 'zh-CN', continuous: true, interimResults: true });
  if (local) r.processLocally = true;
  let error = '';
  let heard = false;
  r.onresult = (e) => {
    heard = true;
    onText([...e.results].map((x) => x[0].transcript).join(''));
  };
  r.onerror = (e) => {
    if (e.error === 'no-speech') error = heard ? '' : '没有听到声音，请靠近麦克风再试一次。';
    else if (e.error !== 'aborted') error = ERRORS[e.error] ?? `语音识别出错：${e.error}`;
  };
  r.onend = () => onEnd(error);
  r.start();
  return {
    /** Finishes; the last words may still arrive before onEnd. */
    stop: () => r.stop(),
    /** Ends at once and ignores anything not delivered yet. */
    cancel: () => { r.onresult = null; r.abort(); },
  };
}
