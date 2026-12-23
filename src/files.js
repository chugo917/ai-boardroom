import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const MAX_FILE_BYTES = 10_000_000;
const MAX_TEXT = 100_000;
const IMAGES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export class FileError extends Error {}

/** Reads one entry of a zip archive, or null. Enough for Office files. */
export function unzip(data, wanted) {
  let end = data.length - 22;
  while (end >= 0 && data.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) return null;
  let at = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left--) {
    const nameLength = data.readUInt16LE(at + 28);
    if (data.toString('utf8', at + 46, at + 46 + nameLength) === wanted) {
      const local = data.readUInt32LE(at + 42);
      const from = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
      const body = data.subarray(from, from + data.readUInt32LE(at + 20));
      return data.readUInt16LE(at + 10) === 0 ? body : inflateRawSync(body, { maxOutputLength: 50_000_000 });
    }
    at += 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  return null;
}

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };
function docxText(data) {
  const xml = unzip(data, 'word/document.xml')?.toString('utf8');
  if (!xml) throw new FileError('读不出这个 Word 文件');
  return xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>\s*<w:tc\b/g, '</w:tc>\t<w:tc').replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(lt|gt|quot|apos|amp);/g, (e) => ENTITIES[e])
    .replace(/\n\s*\n+/g, '\n\n').trim();
}

function plainText(data) {
  if (data[0] === 0xff && data[1] === 0xfe) return data.toString('utf16le', 2);
  if (data.subarray(0, 4000).includes(0)) return null; // binary
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data); } catch { /* not UTF-8 */ }
  try { return new TextDecoder('gb18030', { fatal: true }).decode(data); } catch { return null; } // older Chinese files
}

/** Turns an upload into { name, mime, text | data }. */
export function readUpload(rawName, data) {
  const name = path.basename(rawName.replace(/\\/g, '/')).replace(/[\u0000-\u001f"<>]/g, '').trim().slice(-120);
  if (!name) throw new FileError('文件没有名字');
  if (!data.length) throw new FileError(`“${name}”是空文件`);
  const ext = path.extname(name).toLowerCase();
  if (ext === '.pdf') {
    if (data.toString('latin1', 0, 5) !== '%PDF-') throw new FileError(`“${name}”不是有效的 PDF`);
    return { name, mime: 'application/pdf', data };
  }
  if (IMAGES[ext]) return { name, mime: IMAGES[ext], data };
  if (['.xlsx', '.xls', '.doc', '.ppt', '.pptx'].includes(ext)) {
    throw new FileError(ext.startsWith('.xls') ? 'Excel 文件请先另存为 CSV 再上传' : `暂不支持 ${ext}，请另存为 PDF 再上传`);
  }
  let text;
  try { text = ext === '.docx' ? docxText(data) : plainText(data); } catch (e) {
    throw e instanceof FileError ? e : new FileError(`读不出“${name}”，文件可能已损坏`);
  }
  if (text == null) throw new FileError(`不支持“${name}”这种文件。可以上传 PDF、Word（docx）、图片和文本文件`);
  if (!text.trim()) throw new FileError(`“${name}”里没有文字`);
  if (text.length > MAX_TEXT) throw new FileError(`“${name}”有 ${Math.round(text.length / 10000)} 万字，超过 10 万字的上限，请拆开再上传`);
  return { name, mime: 'text/plain', text };
}
