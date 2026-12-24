// Every member has a drawn face. Colour comes from the seat, the shape from the
// company behind the AI, so they can be told apart at a glance.

export const COLORS = ['#3b6cf0', '#e0552f', '#0f9170', '#a14fc4', '#c98a06', '#d1417f', '#1791b0', '#6f7d2b'];

const SHAPES = { 'claude-code': 'round', 'codex-cli': 'square', gemini: 'arch', antigravity: 'arch' };
export const partOf = (member) => SHAPES[member?.adapter] ?? 'round';

const BODY = {
  round: '<circle cx="20" cy="20" r="20"/>',
  square: '<rect x="1" y="1" width="38" height="38" rx="11"/>',
  arch: '<path d="M20 0c11 0 19 8 19 19v13c0 5-3 8-8 8H9c-5 0-8-3-8-8V19C1 8 9 0 20 0z"/>',
};
const MOUTH = {
  round: '<path d="M13.500 26.500q6.500 6 13 0"/>',
  square: '<path d="M14 28h12"/>',
  arch: '<path d="M14.500 27q6 4 11-1"/>',
};

/** @returns {HTMLElement} a face; `state` changes the expression */
export function face({ color, part = 'round', state = '', size = 38 }) {
  const n = document.createElement('span');
  n.className = `face ${state}`;
  n.style.setProperty('--size', `${size}px`);
  n.style.setProperty('--seat', color);
  n.setAttribute('aria-hidden', 'true');
  // Only constants from this file go into the markup.
  n.innerHTML = `<svg viewBox="0 0 40 40"><g class="body">${BODY[part]}</g>
    <g class="eyes"><circle cx="13.500" cy="18.500" r="4.600"/><circle cx="26.500" cy="18.500" r="4.600"/></g>
    <g class="pupils"><circle cx="13.900" cy="18.900" r="2.300"/><circle cx="26.900" cy="18.900" r="2.300"/></g>
    <g class="brows"><path d="M9.500 11.500l7 2.600M30.500 11.500l-7 2.600"/></g><g class="raised"><path d="M9.500 11q4-2.600 8 0M22.500 11q4-2.600 8 0"/></g>
    <g class="glad"><path d="M9.500 19.500q4-5 8 0M22.500 19.500q4-5 8 0"/></g>
    <g class="lids"><path d="M9.500 19q4 3 8 0M22.500 19q4 3 8 0"/></g>
    <g class="lines"><g class="mouth">${MOUTH[part]}</g><path class="frown" d="M14.500 29.500q5.500-4 11 0"/><ellipse class="talk" cx="20" cy="28.500" rx="4.500" ry="3.200"/></g></svg>`;
  return n;
}
