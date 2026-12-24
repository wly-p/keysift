// 尋找與取代。只取代值，而且只改原文中的那幾個值，其他文字與空白完全不動。
import { extract, type Out } from './extract.ts';
import type { RunOptions, Source } from './source.ts';
import { TextError } from './text.ts';
import type { Format, Handler, ScalarType } from './tokenizer.ts';
import type { Known } from './where.ts';

export interface Find { text: string; regex: boolean; matchCase: boolean }
export interface Match { from: number; to: number; put: string }
export const MAX_PATCHES = 500_000;

/** 空白代表沒有要找的東西；正規表示式寫錯時丟出說明 */
export function finder(f: Find): RegExp | null {
  if (!f.text) return null;
  try { return new RegExp(f.regex ? f.text : f.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), f.matchCase ? 'g' : 'gi'); }
  catch { throw new TextError('正規表示式寫法有誤', 'Invalid regular expression'); }
}
const expand = (put: string, m: RegExpMatchArray, regex: boolean) =>
  regex ? put.replace(/\$(\$|&|\d)/g, (_, k: string) => (k === '$' ? '$' : k === '&' ? m[0] : m[+k] ?? '')) : put;

export function matchesOf(text: string, rx: RegExp, put = '', regex = false): Match[] {
  const out: Match[] = [];
  for (const m of text.matchAll(rx)) if (m[0]) out.push({ from: m.index, to: m.index + m[0].length, put: expand(put, m, regex) });
  return out;
}

const PLAIN = /^(-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|true|false|null)$/;
/** 字串維持字串；數字、true、null 取代後還是合法的值就維持型別，否則變成字串 */
export function replaced(type: ScalarType, text: string, ms: readonly Match[]): string {
  let out = '', at = 0;
  for (const m of ms) { out += text.slice(at, m.from) + m.put; at = m.to; }
  out += text.slice(at);
  return type !== 'string' && PLAIN.test(out) ? out : JSON.stringify(out);
}

export interface Patch { at: number; text: string }
export interface ReplaceRequest {
  find: Find;
  put: string;
  where: string;
  /** 只取代這個位置的第幾處；沒有設定就全部取代 */
  only?: { at: number; nth: number };
}

const nowhere: Out = { open() {}, close() {}, value() {}, row() {} };

/** 找出要改的值。清單裡的值要等整筆讀完，才知道符不符合條件。 */
export async function planReplace(source: Source, format: Format, r: ReplaceRequest, opts: RunOptions & { known?: Known } = {}): Promise<{ patches: Patch[]; count: number }> {
  const rx = finder(r.find);
  const patches: Patch[] = [];
  let count = 0;
  if (!rx) return { patches, count };
  let waiting: { patch: Patch; n: number }[] = [], kept = true;
  await extract(source, format, { version: 2, name: '', fields: [], where: r.where, output: { format: 'json', shape: 'nested', indent: 'min' } }, nowhere, {
    ...opts, duplicates: false,
    onItem: (_, __, ok) => { kept = ok; },
    also: (x): Handler => {
      const settle = () => {
        if (x.undecided) return;
        if (kept) for (const w of waiting) { patches.push(w.patch); count += w.n; }
        if (patches.length > MAX_PATCHES) throw new TextError(`超過 ${MAX_PATCHES.toLocaleString()} 個值要取代，請先加上條件縮小範圍`, `More than ${MAX_PATCHES.toLocaleString()} values to replace. Add a condition to narrow it down`);
        waiting = [];
        kept = true;
      };
      return {
        startObject() { x.startObject(); }, startArray() { x.startArray(); },
        endObject() { x.endObject(); settle(); }, endArray() { x.endArray(); settle(); },
        key(k) { x.key(k); },
        scalar(type, text, at = -1) {
          if (!r.only || r.only.at === at) {
            let ms = matchesOf(text, rx, r.put, r.find.regex);
            if (r.only) ms = ms.slice(r.only.nth, r.only.nth + 1);
            if (ms.length) waiting.push({ patch: { at, text: replaced(type, text, ms) }, n: ms.length });
          }
          x.scalar(type, text);
          settle();
        },
        commitLine() { x.commitLine(); settle(); },
        rollbackLine() { x.rollbackLine(); waiting = []; kept = true; },
      };
    },
  });
  return { patches, count };
}

const ends = (b: number) => b <= 32 || b === 44 || b === 93 || b === 125;
/** 照原文輸出，只換掉要改的值 */
export async function* applyPatches(source: Source, patches: readonly Patch[], signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  let pos = 0, k = 0, skip: 'string' | 'bare' | null = null, escaped = false;
  for await (const chunk of source.open()) {
    signal?.throwIfAborted();
    let from = 0, p = 0;
    while (p < chunk.length) {
      if (skip) {
        const b = chunk[p]!;
        if (skip === 'bare') { if (!ends(b)) { p++; continue; } }
        else {
          p++;
          if (escaped) { escaped = false; continue; }
          if (b === 92) { escaped = true; continue; }
          if (b !== 34) continue;
        }
        skip = null;
        from = p;
        continue;
      }
      const at = k < patches.length ? patches[k]!.at - pos : Infinity;
      if (at >= chunk.length) break;
      if (at > from) yield chunk.subarray(from, at);
      yield encoder.encode(patches[k++]!.text);
      skip = chunk[at] === 34 ? 'string' : 'bare';
      p = skip === 'string' ? at + 1 : at;
    }
    if (!skip && from < chunk.length) yield chunk.subarray(from);
    pos += chunk.length;
  }
}

/** 原文中每個字各占幾格：\n、\u4e2d 這類寫法不只一格。回傳每個字在原文的起點，最後一個是結尾。 */
export function rawSpots(raw: string): number[] {
  const out: number[] = [];
  let at = raw[0] === '"' ? 1 : 0;
  const end = raw[0] === '"' ? raw.length - 1 : raw.length;
  while (at < end) { out.push(at); at += raw[at] === '\\' && raw[0] === '"' ? (raw[at + 1] === 'u' ? 6 : 2) : 1; }
  out.push(end);
  return out;
}
