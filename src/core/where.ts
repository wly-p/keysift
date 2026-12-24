// 類 SQL 的過濾條件。比對的是脫敏前的原值；數字以原始文字比較，長整數不失真。
import { both, TextError, type Text } from './text.ts';
import { formatPath, parsePath, type Seg } from './path.ts';
import { MISSING, Num, type Value } from './value.ts';

export interface FieldRef { path: string; segs: Seg[] }
export type Get = (field: number) => Value | typeof MISSING;
export interface Where { fields: FieldRef[]; test(get: Get): boolean }
/** 資料裡有的路徑；null 代表不檢查，照字面使用 */
export type Known = readonly FieldRef[] | null;

export type TokenKind = 'space' | 'str' | 'op' | 'punc' | 'num' | 'kw' | 'word' | 'bad';
export interface Token { t: string; k: TokenKind }

const INT = /^-?\d+$/;
export const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;
const KEYWORD = /^(and|or|not|like|in|is|null|true|false)$/i;

/** 兩邊都是數字時比大小（整數不失真），否則比文字順序，日期 2026-01-02 也適用 */
export function order(a: string, b: string): number {
  if (INT.test(a) && INT.test(b)) { const d = BigInt(a) - BigInt(b); return d > 0n ? 1 : d < 0n ? -1 : 0; }
  if (NUMBER.test(a) && NUMBER.test(b)) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function lex(text: string): Token[] {
  const re = /(\s+)|('(?:[^']|'')*'?)|(<>|[<>!=]=|[<>=])|([(),])|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.[{]))|((?:\["(?:[^"\\]|\\.)*"\]|[^\s<>!=(),'"])+)|([\s\S])/g;
  const out: Token[] = [];
  for (const m of text.matchAll(re)) {
    const k: TokenKind = m[1] ? 'space' : m[2] ? 'str' : m[3] ? 'op' : m[4] ? 'punc' : m[5] ? 'num' : m[6] ? (KEYWORD.test(m[0]) ? 'kw' : 'word') : 'bad';
    out.push({ t: m[0], k });
  }
  return out;
}

/** 路徑在條件裡的寫法：含空白、逗號或會被看成關鍵字的 key 要加引號 */
export function wherePath(segs: readonly Seg[]): string {
  const plain = formatPath(segs);
  const one = lex(plain);
  if (one.length === 1 && one[0]!.k === 'word') return plain;
  let out = '';
  for (const s of segs) out += s.t !== 'key' ? (out && s.t === 'dynkey' ? '.' : '') + formatPath([s]) : `[${JSON.stringify(s.k)}]`;
  return out;
}

export function literal(type: string, text: string): string {
  return type === 'string' ? `'${text.replaceAll("'", "''")}'` : text;
}

const loose = (p: string) => p.replaceAll('[]', '');
const tail = (p: string) => loose(p).split('.').pop()!.toLowerCase();

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

export function findField(name: string, known: Known): FieldRef {
  let segs: Seg[] | null = null;
  try { segs = parsePath(name); } catch { /* 下面給出更清楚的說明 */ }
  const path = segs && formatPath(segs);
  if (!known) {
    if (!segs || !path) throw new TextError(`「${name}」不是合法的路徑`, `“${name}” is not a valid path`);
    return { path, segs };
  }
  const exact = known.find((f) => f.path === path);
  if (exact) return exact;
  const same = known.filter((f) => loose(f.path) === loose(name));
  if (same.length === 1) return same[0]!;
  const ends = known.filter((f) => loose(f.path).endsWith('.' + loose(name)));
  if (ends.length) throw new TextError(`請寫完整路徑：${ends.length > 1 ? `「${name}」有 ${ends.length} 個，` : ''}例如 ${wherePath(ends[0]!.segs)}`, `Write the full path${ends.length > 1 ? ` (“${name}” appears in ${ends.length} places)` : ''}, e.g. ${wherePath(ends[0]!.segs)}`);
  const last = tail(name);
  const twins = known.filter((f) => tail(f.path) === last).map((f) => f.path);
  if (twins.length) throw new TextError(`找不到 key「${name}」，資料裡的 ${last} 在：${twins.slice(0, 5).join('、')}`, `Key “${name}” not found. ${last} is at: ${twins.slice(0, 5).join(', ')}`);
  let best: FieldRef | null = null, least = 3;
  for (const f of known) { const d = distance(last, tail(f.path)); if (d < least) { least = d; best = f; } }
  throw new TextError(`找不到 key「${name}」${best ? `，是不是 ${wherePath(best.segs)}？` : ''}`, `Key “${name}” not found${best ? `. Did you mean ${wherePath(best.segs)}?` : ''}`);
}

type Leaf = string | boolean | Num;
/** 路徑經過陣列時會有多個值；null 與不存在的不算 */
function leaves(v: Value | typeof MISSING, out: Leaf[] = []): Leaf[] {
  if (v === MISSING || v === null || typeof v === 'symbol') return out;
  if (typeof v === 'string' || typeof v === 'boolean' || v instanceof Num) out.push(v);
  else if (Array.isArray(v)) for (const x of v) leaves(x, out);
  else for (const x of v.values()) leaves(x, out);
  return out;
}
const textOf = (x: Leaf) => (x instanceof Num ? x.text : String(x));

interface Lit { k: 'str' | 'num' | 'bool' | 'null'; v: string }
type Test = (get: Get) => boolean;

function equal(x: Leaf, lit: Lit): boolean {
  if (lit.k === 'bool') return typeof x === 'boolean' && String(x) === lit.v;
  if (lit.k === 'num') return typeof x !== 'boolean' && NUMBER.test(textOf(x)) && order(textOf(x), lit.v) === 0;
  return textOf(x) === lit.v;
}
function compare(x: Leaf, op: string, lit: Lit): boolean {
  if (x === '' || typeof x === 'boolean' || lit.k === 'bool') return false;
  const text = textOf(x);
  if (lit.k === 'num' ? !NUMBER.test(text) : x instanceof Num && !NUMBER.test(lit.v)) return false;
  const d = order(text, lit.v);
  return op === '>' ? d > 0 : op === '<' ? d < 0 : op === '>=' ? d >= 0 : d <= 0;
}

/** LIKE 的樣式：* 與 % 都代表任意文字（可以是空的）；要比對這兩個符號本身時前面加 \\ */
function likeTest(pattern: string): (text: string) => boolean {
  // 以萬用字元切開後依序往後找，樣式再複雜也不會變慢
  const parts = [''];
  for (const [all, escaped, any] of pattern.toLowerCase().matchAll(/\\([\\%*])|([%*]+)|[^\\%*]+|\\/g)) { if (any) parts.push(''); else parts[parts.length - 1] += escaped ?? all; }
  const first = parts[0]!, last = parts.at(-1)!, middle = parts.slice(1, -1);
  return (raw) => {
    const text = raw.toLowerCase();
    if (parts.length === 1) return text === first;
    if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
    let at = first.length;
    for (const m of middle) { const i = text.indexOf(m, at); if (i < 0) return false; at = i + m.length; }
    return at <= text.length - last.length;
  };
}
/** 把文字放進 LIKE 的樣式時，讓 * 與 % 只代表自己 */
export const likeText = (text: string) => text.replace(/[\\%*]/g, '\\$&');

/** 解析失敗時丟出可以直接顯示的說明。空白的條件代表全部符合。 */
export function parseWhere(text: string, known: Known): Where {
  const ts = lex(text).filter((t) => t.k !== 'space');
  const fields: FieldRef[] = [];
  let i = 0;
  const eat = (w: string) => ts[i]?.t.toLowerCase() === w && ts[i]!.k !== 'str' && !!++i;
  const need = (w: string) => { if (!eat(w)) throw new TextError(`這裡少了 ${w.toUpperCase()}`, `Missing ${w.toUpperCase()} here`); };
  const lit = (): Lit => {
    const t = ts[i++];
    if (!t) throw new TextError('還沒打完：要比對什麼值？', 'Not finished: which value to compare?');
    if (t.k === 'str') {
      if (!/^'(?:[^']|'')*'$/.test(t.t)) throw new TextError('字串少了結尾的引號', 'The text is missing its closing quote');
      return { k: 'str', v: t.t.slice(1, -1).replaceAll("''", "'") };
    }
    if (t.k === 'num') return { k: 'num', v: t.t };
    const w = t.t.toLowerCase();
    if (w === 'true' || w === 'false') return { k: 'bool', v: w };
    if (w === 'null') return { k: 'null', v: '' };
    throw t.t === '"' ? new TextError("文字要用單引號包住，例如 'abc'", "Put text in single quotes, e.g. 'abc'") : new TextError(`文字要加引號，例如 '${t.t}'`, `Put text in quotes, e.g. '${t.t}'`);
  };
  const cond = (): Test => {
    if (eat('not')) { const f = cond(); return (g) => !f(g); }
    if (eat('(')) { const f = any(); need(')'); return f; }
    const t = ts[i++];
    if (!t) throw new TextError('還沒打完：後面要接一個條件', 'Not finished: a condition should follow');
    if (t.k !== 'word') throw new TextError(`這裡應該是 key，不是 ${t.t}`, `Expected a key here, not ${t.t}`);
    const field = findField(t.t, known);
    let n = fields.findIndex((f) => f.path === field.path);
    if (n < 0) n = fields.push(field) - 1;
    const vals = (g: Get) => leaves(g(n));
    const hasValue = (g: Get) => vals(g).some((x) => x !== '');
    if (eat('is')) { const not = eat('not'); need('null'); return (g) => hasValue(g) === not; }
    const not = eat('not');
    if (eat('like')) {
      const like = likeTest(lit().v);
      return (g) => vals(g).some((x) => like(textOf(x))) !== not;
    }
    if (eat('in')) {
      need('(');
      const list = [lit()];
      while (eat(',')) list.push(lit());
      need(')');
      return (g) => vals(g).some((x) => list.some((v) => equal(x, v))) !== not;
    }
    const op = ts[i++];
    if (not || op?.k !== 'op') throw new TextError(`「${t.t}」後面要接 =、!=、>、<、LIKE、IN 或 IS NULL`, `“${t.t}” must be followed by =, !=, >, <, LIKE, IN or IS NULL`);
    const v = lit();
    if (op.t === '=' || op.t === '==') return v.k === 'null' ? (g) => !hasValue(g) : (g) => vals(g).some((x) => equal(x, v));
    if (op.t === '!=' || op.t === '<>') return v.k === 'null' ? hasValue : (g) => !vals(g).some((x) => equal(x, v));
    if (v.k === 'null') throw new TextError('NULL 不能比大小，請用 IS NULL', 'NULL can’t be compared by size. Use IS NULL');
    return (g) => vals(g).some((x) => compare(x, op.t, v));
  };
  const all = (): Test => { const fs = [cond()]; while (eat('and')) fs.push(cond()); return (g) => fs.every((f) => f(g)); };
  const any = (): Test => { const fs = [all()]; while (eat('or')) fs.push(all()); return (g) => fs.some((f) => f(g)); };
  if (!ts.length) return { fields, test: () => true };
  const test = any();
  if (i < ts.length) throw new TextError(`「${ts[i]!.t}」前面少了 AND 或 OR`, `Missing AND or OR before “${ts[i]!.t}”`);
  return { fields, test };
}

/** 在現有條件後面加一個「只看這個值」 */
export function andWhere(now: string, one: string): string {
  now = now.trim();
  if (!now) return one;
  if (now.includes(one)) return now;
  return `${lex(now).some((t) => t.k === 'kw' && t.t.toLowerCase() === 'or') ? `(${now})` : now} AND ${one}`;
}

/** note 是資料裡的值時不翻譯，直接是文字 */
export interface Tip { put: string; note: Text | string; next: string }
const OPS = [
  { put: '=', note: both('等於', 'equals') }, { put: '!=', note: both('不等於', 'does not equal') }, { put: '>', note: both('大於', 'greater than') }, { put: '<', note: both('小於', 'less than') },
  { put: 'LIKE', note: both('模糊比對，* 代表任何文字', 'fuzzy match, * is any text') }, { put: 'IS NULL', note: both('沒有值', 'has no value') }, { put: 'IS NOT NULL', note: both('有值', 'has a value') },
];
/** 用出現過的值示範 LIKE 的三種寫法 */
function likeTips(seen: readonly { put: string }[]): { put: string; note: Text }[] {
  const text = seen.map(({ put }) => (put.startsWith("'") ? put.slice(1, -1).replaceAll("''", "'") : put)).find((x) => [...x].length > 1);
  if (!text) return [];
  const chars = [...text], n = Math.min(4, Math.ceil(chars.length / 2)), quote = (x: string) => likeText(x).replaceAll("'", "''");
  const head = quote(chars.slice(0, n).join('')), end = quote(chars.slice(-n).join(''));
  return [{ put: `'${head}*'`, note: both('開頭是', 'starts with') }, { put: `'*${end}'`, note: both('結尾是', 'ends with') }, { put: `'*${head}*'`, note: both('包含', 'contains') }];
}
/** 打字提示。values 提供某個 key 出現過的值（已寫成條件裡的樣子） */
export function suggest(text: string, fields: readonly (FieldRef & { sample: string })[], values: (path: string) => { put: string; note: Text | string }[]): Tip[] {
  const ts = lex(text), last = ts.at(-1);
  const partial = last && (last.k === 'word' || (last.k === 'kw' && !/^(null|true|false)$/i.test(last.t))) ? last.t : '';
  let want: 'key' | 'op' | 'value' | 'join' = 'key', key = '', like = false;
  for (const t of partial ? ts.slice(0, -1) : ts) {
    const w = t.t.toLowerCase();
    if (t.k === 'space') continue;
    if (/^(and|or|not)$/.test(w) || (t.k === 'punc' && w !== ')' && want === 'key')) want = 'key';
    else if (t.k === 'word' && want === 'key') { key = t.t; want = 'op'; }
    else if (t.k === 'op' || w === 'like') { want = 'value'; like = t.k === 'kw'; }
    else if (t.k === 'str' || t.k === 'num' || /^(true|false|null)$/.test(w) || w === ')') want = 'join';
  }
  if (last && !partial && last.k !== 'space' && last.k !== 'op' && last.k !== 'punc') return [];
  let list: { put: string; note: Text | string }[] = [];
  if (want === 'key') list = fields.map((f) => ({ put: wherePath(f.segs), note: f.sample }));
  if (want === 'op') list = OPS;
  if (want === 'join') list = [{ put: 'AND', note: both('而且', 'both must match') }, { put: 'OR', note: both('或者', 'either can match') }];
  if (want === 'value' && key) { try { const seen = values(findField(key, fields).path); list = like ? likeTips(seen) : seen; } catch { /* 還沒打對 key */ } }
  const head = text.slice(0, text.length - partial.length);
  return list.filter((x) => x.put !== partial && x.put.toLowerCase().includes(partial.toLowerCase())).slice(0, 9)
    .map((x) => ({ ...x, next: head + (head && !/[\s(]$/.test(head) ? ' ' : '') + x.put + ' ' }));
}
