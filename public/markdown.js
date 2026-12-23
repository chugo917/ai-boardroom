// Renders the Markdown that chat models use, straight to DOM nodes. Text is
// never parsed as HTML.

const INLINE = /(`[^`\n]+`|\*\*[^\n]+?\*\*|(?<![*\w])\*[^*\s][^*\n]*\*(?![*\w])|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()，。；、]+)/;

const el = (tag, ...children) => { const n = document.createElement(tag); n.append(...children); return n; };

function inline(text, names) {
  const out = document.createDocumentFragment();
  for (const bit of text.split(INLINE)) {
    if (!bit) continue;
    const link = bit.match(/^\[([^\]]+)\]\((.+)\)$/) ?? (/^https?:/.test(bit) ? [bit, bit, bit] : null);
    if (link) {
      const a = el('a', link[1]);
      Object.assign(a, { href: link[2], target: '_blank', rel: 'noopener noreferrer' });
      out.append(a);
    } else if (/^`.+`$/.test(bit)) out.append(el('code', bit.slice(1, -1)));
    else if (/^\*\*.+\*\*$/.test(bit)) out.append(el('strong', inline(bit.slice(2, -2), names)));
    else if (/^\*.+\*$/.test(bit)) out.append(el('em', inline(bit.slice(1, -1), names)));
    else out.append(mentions(bit, names));
  }
  return out;
}

function mentions(text, names) {
  const out = document.createDocumentFragment();
  const sorted = [...names].sort((a, b) => b.length - a.length);
  let from = 0;
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    const name = sorted.find((n) => text.startsWith(n, i + 1));
    if (!name) continue;
    const m = el('span', `@${name}`);
    m.className = 'mention';
    out.append(text.slice(from, i), m);
    from = i + 1 + name.length;
  }
  out.append(text.slice(from));
  return out;
}

const ITEM = /^(\s*)([-*+•]|\d+[.)、])\s+(.*)$/;
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

export function markdown(text, names = []) {
  const out = document.createDocumentFragment();
  const lines = text.replace(/\r/g, '').split('\n');
  const put = (s) => inline(s, names);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) i++;
    else if ((m = line.match(/^\s*```/))) {
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.append(el('pre', el('code', code.join('\n'))));
    } else if ((m = line.match(/^#{1,6}\s+(.*)$/))) { out.append(el('h4', put(m[1]))); i++; }
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.append(el('hr')); i++; }
    else if (/^\s*>/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ''));
      out.append(el('blockquote', markdown(quote.join('\n'), names)));
    } else if (line.includes('|') && /^\s*\|?\s*:?-{2,}.*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      const table = el('table', el('tr', ...cells(line).map((c) => el('th', put(c)))));
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) table.append(el('tr', ...cells(lines[i]).map((c) => el('td', put(c)))));
      const wrap = el('div', table);
      wrap.className = 'table';
      out.append(wrap);
    } else if (ITEM.test(line)) {
      const stack = []; // open lists, outermost first
      for (; i < lines.length; i++) {
        m = lines[i].match(ITEM);
        if (!m) {
          if (!lines[i].trim() && ITEM.test(lines[i + 1] ?? '')) continue; // a blank line between items
          if (/^\s{2,}\S/.test(lines[i])) { stack.at(-1).list.lastChild.append(el('br'), put(lines[i].trim())); continue; }
          break;
        }
        const depth = m[1].length;
        while (stack.length > 1 && depth < stack.at(-1).depth) stack.pop();
        if (!stack.length || depth > stack.at(-1).depth + 1) {
          const list = el(/\d/.test(m[2]) ? 'ol' : 'ul');
          if (list.tagName === 'OL') list.start = parseInt(m[2], 10);
          (stack.at(-1)?.list.lastChild ?? out).append(list);
          stack.push({ depth, list });
        }
        stack.at(-1).list.append(el('li', put(m[3])));
      }
    } else {
      const p = el('p', put(line));
      for (i++; i < lines.length && lines[i].trim() && !/^\s*(```|>|#{1,6}\s)/.test(lines[i]) && !ITEM.test(lines[i]); i++) {
        if (lines[i].includes('|') && lines[i + 1]?.includes('--')) break;
        p.append(el('br'), put(lines[i]));
      }
      out.append(p);
    }
  }
  return out;
}
