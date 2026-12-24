// 左邊的搜尋結果與顯示內容
import { finder, matchesOf, rawSpots, type Find, type Match } from '../core/replace.ts';
import type { Line, View } from '../core/view.ts';

export interface Hit extends Match { line: number; isKey: boolean; nth: number }
export const isScalar = (l: Line) => l.type !== 'close' && l.type !== 'object' && l.type !== 'array';

/** 依畫面順序找出每一處；取代時只看值。skip 是要跳過的行：搜尋涵蓋全部，取代只看符合條件的。寫錯正規表示式會丟出說明。 */
export function findAll(lines: Line[], skip: Uint8Array | null, find: Find, put: string, replacing: boolean): Hit[] {
  const rx = finder(find), out: Hit[] = [];
  if (!rx) return out;
  for (const [n, l] of lines.entries()) {
    if (skip?.[n]) continue;
    if (l.key !== null && !replacing) matchesOf(l.key, rx).forEach((m, nth) => out.push({ ...m, line: n, isKey: true, nth }));
    if (isScalar(l)) matchesOf(l.text, rx, put, find.regex).forEach((m, nth) => out.push({ ...m, line: n, isKey: false, nth }));
  }
  return out;
}

/** 哪些行要變亮；整包選到時，從開頭括號到結尾括號都亮 */
export function litLines(lines: Line[], picked: Set<string>): Uint8Array {
  const out = new Uint8Array(lines.length), stack: number[] = [];
  lines.forEach((l, i) => {
    if (l.type === 'close') { out[i] = stack.pop() ?? 0; return; }
    out[i] = (l.path !== null && picked.has(l.path)) || (l.pick !== null && picked.has(l.pick)) ? 1 : 0;
    if (!isScalar(l) && l.text.length === 1) stack.push(out[i]!);
  });
  return out;
}

export type Hidden = Record<string, number[]>;
/** 哪些行被條件濾掉：0 沒有、1 濾掉、2 濾掉而且是那一段的第一行（要標「不符合」） */
export function hiddenLines(lines: Line[], hidden: Hidden, noMatch: boolean): Uint8Array {
  const sets = new Map(Object.entries(hidden).map(([k, v]) => [k, new Set(v)]));
  const out = new Uint8Array(lines.length);
  if (noMatch) { out.fill(1); if (out.length) out[0] = 2; return out; }
  if (sets.size) lines.forEach((l, i) => {
    if (l.list === null || !sets.get(l.list)?.has(l.nth)) return;
    const prev = lines[i - 1];
    out[i] = prev?.list === l.list && prev.nth === l.nth ? 1 : 2;
  });
  return out;
}

// ---- 原樣 ----
export interface Atom { a: number; b: number; line: number; isKey: boolean }
export interface Raw {
  text: string;
  /** key 與值在文字中的範圍 */
  atoms: Atom[];
  /** 每個符號的位置與它屬於哪一行，用來判斷哪一段被濾掉 */
  marks: { at: number; line: number }[];
  cut: boolean;
}
/** 原樣最多顯示這麼多位元組 */
export const RAW_BYTES = 5e6;

export async function readRaw(blob: Blob, view: View): Promise<Raw> {
  const end = Math.min(view.end, RAW_BYTES);
  const part = blob.slice(0, end);
  const head = new Uint8Array(await part.slice(0, 3).arrayBuffer());
  const text = (await part.text()).replace(/\uFFFD+$/, '');
  let byte = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0, at = 0;
  const spot = (target: number) => {
    while (byte < target && at < text.length) {
      const c = text.charCodeAt(at);
      if (c >= 0xd800 && c < 0xdc00) { byte += 4; at += 2; } else { byte += c < 0x80 ? 1 : c < 0x800 ? 2 : 3; at++; }
    }
    return at;
  };
  const stop = (from: number) => {
    let i = from;
    if (text[i] !== '"') { while (i < text.length && !/[\s,\]}]/.test(text[i]!)) i++; return i; }
    for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    return Math.min(i + 1, text.length);
  };
  const atoms: Atom[] = [], marks: Raw['marks'] = [];
  for (let n = 0; n < view.lines.length; n++) {
    const l = view.lines[n]!;
    if (Math.max(l.keyAt, l.at) >= end) break;
    if (l.keyAt >= 0) { const a = spot(l.keyAt); atoms.push({ a, b: stop(a), line: n, isKey: true }); marks.push({ at: a, line: n }); }
    if (l.at < 0) continue;
    const a = spot(l.at);
    marks.push({ at: a, line: n });
    if (isScalar(l)) atoms.push({ a, b: stop(a), line: n, isKey: false });
  }
  return { text, atoms, marks, cut: end < blob.size };
}

/** 依寬度折行。等寬字型中，中文與表情符號算兩格。 */
export function wrap(text: string, columns: number): number[] {
  const starts = [0];
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) { starts.push(i + 1); width = 0; continue; }
    if (c >= 0xdc00 && c < 0xe000) continue; // 表情符號的後半
    const w = c === 9 ? 4 - (width % 4) : c === 13 ? 0 : c < 0x2e80 && !(c >= 0x1100 && c < 0x1200) && !(c >= 0x2010 && c < 0x2e80) ? 1 : 2;
    if (width + w > columns) { starts.push(i); width = 0; }
    width += w;
  }
  return starts;
}
/** 最後一個 at <= pos 的位置 */
export function indexAt<T>(list: readonly T[], pos: number, at: (x: T) => number): number {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (at(list[mid]!) <= pos) lo = mid + 1; else hi = mid; }
  return lo - 1;
}

export interface Piece { text: string; kind: '' | 'hit' | 'now' | 'put' }
const inside = (t: string) => JSON.stringify(t).slice(1, -1);
/** 把文字切成一般、符合、取代後三種片段 */
export function pieces(text: string, hits: Hit[] | undefined, now: Hit | undefined, replacing: boolean, quoted: boolean): Piece[] {
  const show = quoted ? inside : (t: string) => t;
  if (!hits) return [{ text: show(text), kind: '' }];
  const out: Piece[] = [];
  let at = 0;
  for (const h of hits) {
    if (h.from > at) out.push({ text: show(text.slice(at, h.from)), kind: '' });
    out.push({ text: show(text.slice(h.from, h.to)), kind: h === now ? 'now' : 'hit' });
    if (replacing && h.put) out.push({ text: show(h.put), kind: 'put' });
    at = h.to;
  }
  if (at < text.length) out.push({ text: show(text.slice(at)), kind: '' });
  return out;
}
/** 原文中一個 key 或值，在 [from, to) 範圍內的片段 */
export function rawPieces(raw: string, hits: Hit[] | undefined, now: Hit | undefined, replacing: boolean, from: number, to: number): Piece[] {
  if (!hits) return [{ text: raw.slice(from, to), kind: '' }];
  const spots = rawSpots(raw), pos = (i: number) => spots[Math.min(i, spots.length - 1)]!;
  const out: Piece[] = [];
  const add = (a: number, b: number, kind: Piece['kind']) => { a = Math.max(a, from); b = Math.min(b, to); if (a < b) out.push({ text: raw.slice(a, b), kind }); };
  let at = 0;
  for (const h of hits) {
    const a = pos(h.from), b = pos(h.to);
    add(at, a, '');
    add(a, b, h === now ? 'now' : 'hit');
    if (replacing && h.put && b > from && b <= to) out.push({ text: inside(h.put), kind: 'put' });
    at = b;
  }
  add(at, raw.length, '');
  return out;
}
