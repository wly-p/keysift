// 事件 + 配方 → 輸出。最外層清單一次只組出一個元素，而且只讀進需要的部分，所以記憶體不隨檔案變大。
import { Masker, REDACTED } from './mask.ts';
import { baseOf, canTest, groupsOf, listsOf, outTree, planOf, toPicks, unique, usedBases, WHOLE_OUT, type Group, type OutNode, type Pick } from './names.ts';
import { appendKey, isPrefix, parsePath, type Seg } from './path.ts';
import type { Recipe } from './recipe.ts';
import { readSource, type ReadResult, type RunOptions, type Source } from './source.ts';
import type { Format, Handler, ScalarType } from './tokenizer.ts';
import { MISMATCH, MISSING, Num, stringify, type Value } from './value.ts';
import { parseWhere, type FieldRef, type Known, type Where } from './where.ts';

export type Cell = Value | typeof MISSING;

/** 輸出的去處。path 是這個 key 對應到哪個選取，供畫面點選。 */
export interface Out {
  open(isArray: boolean, key: string | null, path: string | null): void;
  close(): void;
  /** json 是可以直接寫出的 JSON 文字 */
  value(json: string, key: string | null, path: string | null): void;
  /** 攤平或表格的一筆 */
  row(cells: Cell[]): void;
  /** JSONL：一筆的開始與結束 */
  record?(done: boolean): void;
}

export interface ListCount { base: string; seen: number; kept: number }

// ---- 需要讀進來的部分 ----
interface Need { children: Map<string, Need>; elem: Need | null; dyn: Need | null; whole: boolean }
const need = (whole = false): Need => ({ children: new Map(), elem: null, dyn: null, whole });
const WHOLE = need(true);
function addNeed(root: Need, segs: readonly Seg[], whole: boolean) {
  let n = root;
  for (const s of segs) {
    if (s.t === 'dynkey') return;
    if (s.t === 'elem') n = n.elem ??= need();
    else if (s.t === 'dyn') n = n.dyn ??= need();
    else { let c = n.children.get(s.k); if (!c) n.children.set(s.k, (c = need())); n = c; }
  }
  n.whole ||= whole;
}
/** 整個都要的位置，底下另外列出的部分也整個都要 */
function spread(n: Need, whole = false) {
  n.whole ||= whole;
  for (const c of [...n.children.values(), n.elem, n.dyn]) if (c) spread(c, n.whole);
}
const stepNeed = (n: Need | null, isArray: boolean, key: string): Need | null =>
  n && ((isArray ? n.elem : n.children.get(key) ?? n.dyn) ?? (n.whole ? WHOLE : null));
const stepOut = (n: OutNode | null, isArray: boolean, key: string): OutNode | null =>
  n && ((isArray ? n.elem : n.children.get(key) ?? n.dyn) ?? (n.whole ? WHOLE_OUT : null));

// ---- 讀值與脫敏 ----
function read(v: Value, segs: readonly Seg[], i = 0, key = ''): Cell {
  const s = segs[i];
  if (!s) return v;
  if (s.t === 'dynkey') return key;
  // 陣列中缺少的位置補 null，讓同一筆的多個陣列欄位能對齊
  const orNull = (x: Value, k: string): Value => { const y = read(x, segs, i + 1, k); return y === MISSING ? null : (y as Value); };
  if (s.t === 'elem') return Array.isArray(v) ? v.map((x) => orNull(x, '')) : MISSING;
  if (!(v instanceof Map)) return MISSING;
  if (s.t === 'dyn') return [...v].map(([k, x]) => orNull(x, k));
  const child = v.get(s.k);
  return child === undefined ? MISSING : read(child, segs, i + 1);
}
const isBox = (v: unknown) => Array.isArray(v) || v instanceof Map;

/** 一個欄位從哪裡讀：每一層清單目前的元素，或整份資料的最外層（-1） */
interface Spot { from: number; rest: Seg[] }
interface Context { at: Value; key: string }
function spotOf(segs: readonly Seg[], chain: readonly Seg[][]): Spot {
  const from = chain.findLastIndex((c) => isPrefix(c, segs));
  return { from, rest: segs.slice(from < 0 ? 0 : chain[from]!.length) };
}

type Mode = 'spine' | 'list' | 'build' | 'skip';
interface Frame {
  mode: Mode; isArray: boolean; need: Need | null; out: OutNode | null;
  path: string; key: string; box: Value[] | Map<string, Value> | null;
  /** 已輸出的動態 key 名稱，只有脫敏時才需要避免重複 */
  names: Set<string> | null;
}
interface Item { base: string; value: Value; key: string; out: OutNode | null; frame: Frame }

export interface Options {
  /** 只輸出這些資料；預設依配方 */
  known: Known;
  rootIsList: boolean;
  /** 不在任何清單裡、但輸出或條件會用到的值，要先讀好 */
  roots: Value;
  /** 重複的 key 出現幾次，只輸出最後一個 */
  repeats?: Map<string, number>;
  /** 選整包時，裡面的 key 也回報路徑，供畫面點選 */
  trace?: boolean;
  /** 每個清單元素是否符合條件 */
  onItem?: (base: string, index: number, kept: boolean) => void;
}

export class Extractor implements Handler {
  counts = new Map<string, ListCount>();
  /** 攤平時的筆數 */
  rows = { seen: 0, kept: 0 };
  private where: Where;
  private group: Group | null = null;
  private level: Seg[][] = [];
  private levelSpots: Spot[] = [];
  private columns: { pick: Pick; spot: Spot; guard: boolean }[] = [];
  private tested = new Map<string, { spots: Spot[] } | null>();
  private masker = new Masker();
  private masks = new Map<string, { pick: Pick; rest: Seg[]; inner: boolean }[]>();
  private stack: Frame[] = [];
  private skipDepth = 0;
  private dynamic = new Set<string>();
  private left = new Map<string, number>();
  private slot: { mode: Mode; need: Need | null; out: OutNode | null; path: string };
  private need = need();
  private tree: OutNode | null = null;
  private line: Item[] = [];
  private mode: 'tree' | 'lines' | 'rows';
  private out: Out;
  private opts: Options;

  constructor(recipe: Recipe, out: Out, opts: Options) {
    this.out = out;
    this.opts = opts;
    this.left = new Map(opts.repeats);
    this.where = parseWhere(recipe.where, opts.known);
    const plan = planOf(recipe, this.where.fields), { picks, group } = plan;
    for (const f of opts.known ?? []) if (f.segs.at(-1)?.t === 'dyn') this.dynamic.add(f.path);
    this.mode = group ? 'rows' : recipe.output.format === 'jsonl' ? 'lines' : 'tree';

    for (const p of picks) {
      const base = baseOf(p.segs);
      const list = this.masks.get(base) ?? [];
      list.push({ pick: p, rest: p.segs.slice(parsePath(base).length), inner: picks.some((q) => q !== p && isPrefix(p.segs, q.segs)) });
      this.masks.set(base, list);
      addNeed(this.need, p.segs, true);
    }
    const used = usedBases(this.where.fields);
    for (const f of this.where.fields) addNeed(this.need, f.segs, true);
    if (!picks.length) this.need.whole = true;
    spread(this.need);

    if (group) {
      this.group = group;
      this.level = this.chain(plan.level);
      this.levelSpots = this.where.fields.map((f) => spotOf(f.segs, this.level));
      this.columns = group.picks.map((pick) => ({
        pick, spot: spotOf(pick.segs, this.level),
        guard: picks.some((q) => q !== pick && !!q.rule.mask && isPrefix(pick.segs, q.segs)),
      }));
    } else this.tree = picks.length ? outTree(picks) : WHOLE_OUT;
    // 只用到最外層的條件會套用到每一份清單
    for (const base of used.length ? used : picks.map((p) => baseOf(p.segs)).filter(Boolean)) this.testFor(base);
    this.slot = { mode: 'spine', need: this.need, out: this.tree, path: '' };
  }

  private chain(level: string): Seg[][] { return listsOf(parsePath(level)).map(parsePath); }

  private testFor(base: string): { spots: Spot[] } | null {
    let t = this.tested.get(base);
    if (t === undefined) {
      t = canTest(this.where.fields, base) ? { spots: this.where.fields.map((f) => spotOf(f.segs, [parsePath(base)])) } : null;
      this.tested.set(base, t);
    }
    return t;
  }

  /** 正在讀清單的某個元素，還不知道它符不符合條件 */
  get undecided(): boolean {
    if (this.line.length) return true;
    const top = this.stack.at(-1);
    return top?.mode === 'build' || (this.skipDepth > 0 && top?.mode === 'list');
  }

  /** 沒有任何清單的條件：整份資料符不符合 */
  static rootPasses(recipe: Recipe, opts: Options): boolean {
    const where = parseWhere(recipe.where, opts.known);
    if (!where.fields.length || usedBases(where.fields).length) return true;
    return where.test((i) => read(opts.roots, where.fields[i]!.segs));
  }

  private get(spots: Spot[], ctx: Context[]) {
    return (i: number) => { const s = spots[i]!, c = ctx[s.from]; return c ? read(c.at, s.rest, 0, c.key) : read(this.opts.roots, s.rest); };
  }

  // ---- 讀取 ----
  private aim(top: Frame, key: string) {
    const n = stepNeed(top.need, top.isArray, key);
    if (top.mode === 'spine') {
      const o = stepOut(top.out, top.isArray, key), path = appendKey(top.path, key);
      const more = this.left.get(path) ?? 1;
      if (more > 1) this.left.set(path, more - 1);
      this.slot = { mode: (n || o) && more === 1 ? 'spine' : 'skip', need: n, out: o, path };
    } else this.slot = { mode: n ? 'build' : 'skip', need: n, out: top.mode === 'list' ? stepOut(top.out, top.isArray, key) : null, path: '' };
  }

  private open(isArray: boolean) {
    if (this.skipDepth) { this.skipDepth++; return; }
    const top = this.stack.at(-1);
    if (top?.isArray) this.aim(top, '');
    const { need: n, out, path } = this.slot;
    let { mode } = this.slot;
    if (mode === 'skip') { this.skipDepth = 1; return; }
    if (mode === 'spine') {
      const list = isArray || !!n?.dyn || !!out?.dyn || this.dynamic.has(path + '{}');
      if (list) mode = 'list';
      if (out && this.mode === 'tree') this.out.open(isArray, top && !top.isArray ? this.nameOf(top, out) : null, out.held?.rule.path ?? (this.trace && out.whole && path ? path : null));
      this.stack.push({ mode, isArray, need: n, out, path: list ? path + (isArray ? '[]' : '{}') : path, key: '', box: null, names: null });
      return;
    }
    this.stack.push({ mode, isArray, need: n, out, path, key: '', box: isArray ? [] : new Map(), names: null });
  }

  /** 最外層物件的 key 名稱 */
  private nameOf(top: Frame, out: OutNode) { return top.out?.children.has(top.key) ? out.name : top.key; }

  private close() {
    if (this.skipDepth) { this.skipDepth--; return; }
    const f = this.stack.pop()!;
    if (f.mode === 'build') this.put(f.box!);
    else if (f.out && this.mode === 'tree') this.out.close();
  }

  private put(v: Value) {
    const top = this.stack.at(-1)!;
    if (top.mode === 'list') {
      const item: Item = { base: top.path, value: v, key: top.isArray ? '' : top.key, out: stepOut(top.out, top.isArray, top.key), frame: top };
      // JSONL 要等整行確定沒錯，才能編代號與輸出
      if (this.opts.rootIsList && this.jsonl) this.line.push(item); else this.settle(item);
    } else if (top.isArray) (top.box as Value[]).push(v);
    else (top.box as Map<string, Value>).set(top.key, v);
  }
  jsonl = false;
  private get trace() { return !!this.opts.trace && this.masks.size > 0; }

  startObject() { this.open(false); }
  startArray() { this.open(true); }
  endObject() { this.close(); }
  endArray() { this.close(); }
  key(k: string) {
    if (this.skipDepth) return;
    const top = this.stack.at(-1)!;
    top.key = k;
    this.aim(top, k);
  }

  scalar(type: ScalarType, text: string) {
    if (this.skipDepth) return;
    const top = this.stack.at(-1);
    if (top?.isArray) this.aim(top, '');
    const { mode, need: n, out, path } = this.slot;
    if (mode === 'skip') return;
    const v: Value = type === 'null' ? null : type === 'string' ? text : type === 'number' ? new Num(text) : text === 'true';
    if (mode === 'build') { this.put(v === null || n!.whole ? v : MISMATCH); return; }
    if (!out || this.mode !== 'tree') return;
    const picked = out.pick || out.whole;
    if (!picked && v !== null) return;
    const mask = out.pick?.rule.mask;
    this.out.value(stringify(mask ? this.masker.apply(v, mask) : v), top ? this.nameOf(top, out) : null, out.pick?.rule.path ?? (this.trace && out.whole && path ? path : null));
  }

  commitLine() {
    const items = this.line;
    this.line = [];
    for (const x of items) this.settle(x);
  }
  rollbackLine() { this.line = []; this.stack.length = 1; this.skipDepth = 0; }

  // ---- 輸出 ----
  private settle(item: Item) {
    const { base, value, key } = item;
    let count = this.counts.get(base);
    if (!count) this.counts.set(base, (count = { base, seen: 0, kept: 0 }));
    const index = count.seen++;
    const t = this.testFor(base);
    const kept = !t || this.where.test(this.get(t.spots, [{ at: value, key }]));
    if (kept) count.kept++;
    this.opts.onItem?.(base, index, kept);
    if (this.mode === 'rows') { if (base === this.group!.base) this.addRows(value, key, !!t); return; }
    if (!kept || !item.out) return;
    const masked = this.maskItem(item);
    if (this.mode === 'lines') {
      this.out.record?.(false);
      const k = this.masks.get(base)?.find((m) => m.rest[0]?.t === 'dynkey')?.pick;
      if (k) {
        this.out.open(false, null, null);
        this.out.value(stringify(masked.key), k.rule.key ?? 'key', k.rule.path);
        if (masked.value instanceof Map) this.entries(masked.value, item.out);
        this.out.close();
      } else this.emit(masked.value, item.out, null, null, base);
      this.out.record?.(true);
    } else if (item.frame.isArray) this.emit(masked.value, item.out, null, item.out.pick?.rule.path ?? null, base);
    else if (!skips(masked.value, item.out)) this.emit(masked.value, item.out, masked.key, item.out.pick?.rule.path ?? null, base);
  }

  /** 攤平：在這個元素底下走到每一筆 */
  private addRows(value: Value, key: string, test: boolean) {
    const ctx: Context[] = [{ at: value, key }];
    const visit = (depth: number) => {
      if (depth === this.level.length) {
        this.rows.seen++;
        if (test && !this.where.test(this.get(this.levelSpots, ctx))) return;
        this.rows.kept++;
        this.out.row(this.cells(ctx));
        return;
      }
      const segs = this.level[depth]!.slice(this.level[depth - 1]!.length);
      const last = segs.at(-1)!;
      const box = read(ctx[depth - 1]!.at, segs.slice(0, -1));
      const list: [string, Value][] = last.t === 'elem' ? (Array.isArray(box) ? box.map((x) => ['', x]) : []) : box instanceof Map ? [...box] : [];
      for (const [k, x] of list) { ctx[depth] = { at: x, key: k }; visit(depth + 1); }
      ctx.length = depth;
    };
    visit(1);
  }

  private cells(ctx: Context[]): Cell[] {
    return this.columns.map(({ pick, spot, guard }) => {
      const c = ctx[spot.from];
      const v = c ? read(c.at, spot.rest, 0, c.key) : read(this.opts.roots, spot.rest);
      const { mask } = pick.rule;
      if (v === MISSING || v === MISMATCH || (!mask && !guard)) return v === MISMATCH ? MISSING : v;
      // 值是清單裡每個元素組成的陣列時，逐個處理
      const depth = spot.rest.filter((s) => s.t === 'elem' || s.t === 'dyn').length;
      return this.deep(v as Value, depth, (x) => (mask ? this.masker.apply(x, mask) : isBox(x) ? REDACTED : x));
    });
  }
  private deep(v: Value, depth: number, f: (v: Value) => Value): Value {
    return depth && Array.isArray(v) ? v.map((x) => this.deep(x, depth - 1, f)) : f(v);
  }

  /** 沒有清單的資料：整份就是一筆 */
  rootRow() {
    if (this.mode !== 'rows' || this.group!.base) return;
    this.rows = { seen: 1, kept: 1 };
    this.out.row(this.cells([]));
  }

  /** 依選取順序脫敏，讓各種形狀的代號相同 */
  private maskItem({ base, value, key, frame }: Item): { value: Value; key: string } {
    for (const { pick, rest, inner } of this.masks.get(base) ?? []) {
      const { mask } = pick.rule;
      if (!mask) continue;
      if (rest[0]?.t === 'dynkey') {
        key = this.masker.apply(key, mask) as string;
        if (this.mode === 'tree') key = unique(key, (frame.names ??= new Set()));
        continue;
      }
      value = this.maskAt(value, rest, 0, (x) => (inner && isBox(x) ? x : this.masker.apply(x, mask)));
    }
    return { value, key };
  }
  private maskAt(v: Value, segs: readonly Seg[], i: number, f: (v: Value) => Value): Value {
    const s = segs[i];
    if (!s) return v === MISMATCH ? v : f(v);
    if (s.t === 'elem') return Array.isArray(v) ? v.map((x) => this.maskAt(x, segs, i + 1, f)) : v;
    if (!(v instanceof Map)) return v;
    if (s.t === 'dyn') {
      if (segs[i + 1]?.t === 'dynkey') { const used = new Set<string>(); return new Map([...v].map(([k, x]) => [unique(f(k) as string, used), x])); }
      for (const [k, x] of v) v.set(k, this.maskAt(x, segs, i + 1, f));
    } else if (s.t === 'key' && v.has(s.k)) v.set(s.k, this.maskAt(v.get(s.k)!, segs, i + 1, f));
    return v;
  }

  /** at 是這個值實際的位置；path 是點它的 key 會選到什麼 */
  private emit(v: Value, n: OutNode, key: string | null, path: string | null, at = n.pick?.rule.path ?? null) {
    if (n.whole || !isBox(v)) { this.raw(n.whole || n.pick ? v : null, key, path, this.trace ? at : null); return; }
    this.out.open(Array.isArray(v), key, path);
    if (Array.isArray(v)) { if (n.elem) for (const x of v) this.emit(x, n.elem, null, n.elem.pick?.rule.path ?? null); } else this.entries(v as Map<string, Value>, n);
    this.out.close();
  }
  private entries(v: Map<string, Value>, n: OutNode) {
    for (const [k, x] of v) {
      const child = n.children.get(k), next = child ?? n.dyn;
      if (!next || skips(x, next)) continue;
      this.emit(x, next, child ? child.name : k, (child ? child.held : next.pick)?.rule.path ?? null);
    }
  }
  private raw(v: Value, key: string | null, path: string | null, at: string | null) {
    if (!isBox(v)) { this.out.value(stringify(v), key, path); return; }
    this.out.open(Array.isArray(v), key, path);
    if (Array.isArray(v)) for (const x of v) this.raw(x, null, null, at === null ? null : at + '[]');
    else {
      const dyn = at !== null && this.dynamic.has(at + '{}');
      for (const [k, x] of v as Map<string, Value>) { const p = at === null ? null : dyn ? at + '{}' : appendKey(at, k); this.raw(x, k, dyn ? null : p, p); }
    }
    this.out.close();
  }
}

/** 選的是更深的內容，但這裡實際上是單一值 */
const skips = (v: Value, n: OutNode) => v === MISMATCH || (!n.whole && !n.pick && v !== null && !isBox(v));

/** 找出不在清單裡、同一個物件中重複的 key。清單元素整筆讀進 Map，本來就只留最後一個。 */
class RepeatFinder implements Handler {
  found = new Map<string, number>();
  private stack: { path: string; seen: Set<string> }[] = [];
  private skip = 0;
  private path = '';
  private open(isArray: boolean) {
    if (this.skip || isArray) this.skip++;
    else this.stack.push({ path: this.path, seen: new Set() });
  }
  private close() { if (this.skip) this.skip--; else this.stack.pop(); }
  startObject() { this.open(false); }
  startArray() { this.open(true); }
  endObject() { this.close(); }
  endArray() { this.close(); }
  key(k: string) {
    if (this.skip) return;
    const top = this.stack.at(-1)!;
    this.path = appendKey(top.path, k);
    // 動態 key 的數量不受限，和結構表一樣不檢查重複
    if (!top.seen.has(k)) { if (top.seen.size < 200) top.seen.add(k); return; }
    this.found.set(this.path, (this.found.get(this.path) ?? 1) + 1);
    // 前一個整段都不輸出，裡面的重複也不用算
    for (const p of this.found.keys()) if (p.startsWith(this.path + '.') || p.startsWith(this.path + '[')) this.found.delete(p);
  }
  scalar() {}
}

/** 先讀好不在清單裡的值。清單與輸出可能比它們早出現，所以要另外讀一次。 */
class RootReader implements Handler {
  value: Value = null;
  private stack: { box: Value[] | Map<string, Value>; need: Need; key: string }[] = [];
  private skip = 0;
  private root: Need;
  constructor(root: Need) { this.root = root; }
  private next(): Need | null { const t = this.stack.at(-1); return t ? stepNeed(t.need, Array.isArray(t.box), t.key) : this.root; }
  private put(v: Value) {
    const t = this.stack.at(-1);
    if (!t) this.value = v; else if (Array.isArray(t.box)) t.box.push(v); else t.box.set(t.key, v);
  }
  private open(box: Value[] | Map<string, Value>) {
    const n = this.skip ? null : this.next();
    if (n) this.stack.push({ box, need: n, key: '' }); else this.skip++;
  }
  private close() { if (this.skip) this.skip--; else this.put(this.stack.pop()!.box); }
  startObject() { this.open(new Map()); }
  startArray() { this.open([]); }
  endObject() { this.close(); }
  endArray() { this.close(); }
  key(k: string) { if (!this.skip) this.stack.at(-1)!.key = k; }
  scalar(type: ScalarType, text: string) {
    const n = this.skip ? null : this.next();
    if (!n) return;
    this.put(type === 'null' ? null : !n.whole ? MISMATCH : type === 'string' ? text : type === 'number' ? new Num(text) : text === 'true');
  }
}

function rootFields(recipe: Recipe, known: Known): FieldRef[] {
  const where = parseWhere(recipe.where, known).fields;
  const { group, picks } = planOf(recipe, where);
  return [...where, ...(group ? picks.map((p) => ({ path: p.rule.path, segs: p.segs })) : [])].filter((f) => !baseOf(f.segs));
}

export interface ExtractResult extends ReadResult { counts: ListCount[]; rows: { seen: number; kept: number }; stopped: boolean; noMatch: boolean }

export async function extract(
  source: Source, format: Format, recipe: Recipe, out: Out,
  opts: RunOptions & {
    known?: Known;
    onItem?: Options['onItem'];
    trace?: boolean;
    /** 同時收到所有事件，供取代使用 */
    also?: (x: Extractor) => Handler;
    /** 每讀完一段呼叫一次；回傳 false 就提早停止 */
    afterChunk?: (bytes: number) => boolean | Promise<boolean>;
    /** 已知沒有重複的 key 時設為 false，可以少讀一次 */
    duplicates?: boolean;
    /** 最外層的值；同一份檔案重複使用時可以快取 */
    cache?: Map<string, Value>;
  } = {},
): Promise<ExtractResult> {
  const known = opts.known ?? null;
  const fields = format === 'jsonl' ? [] : rootFields(recipe, known);
  let roots: Value = new Map();
  if (fields.length) {
    const id = fields.map((f) => f.path).sort().join('\n');
    const cached = opts.cache?.get(id);
    if (cached !== undefined) roots = cached;
    else {
      const root = need();
      for (const f of fields) addNeed(root, f.segs, true);
      spread(root);
      const reader = new RootReader(root);
      await readSource(source, format, reader, { signal: opts.signal });
      roots = reader.value;
      opts.cache?.set(id, roots);
    }
  }
  let repeats: Map<string, number> | undefined;
  if (format === 'json' && opts.duplicates !== false) {
    const f = new RepeatFinder();
    await readSource(source, format, f, { signal: opts.signal });
    repeats = f.found;
  }
  const options: Options = { known, rootIsList: format === 'jsonl', roots, repeats, onItem: opts.onItem, trace: opts.trace };
  const x = new Extractor(recipe, out, options);
  x.jsonl = format === 'jsonl';
  const groups = groupsOf(toPicks(recipe.fields), []);
  const onlyRoot = !groups.some((g) => g.base);
  if (onlyRoot && !Extractor.rootPasses(recipe, options)) {
    if (recipe.output.format !== 'jsonl' && !planOf(recipe, []).group) { out.open(false, null, null); out.close(); }
    return { errors: [], errorCount: 0, counts: [], rows: { seen: 1, kept: 0 }, stopped: false, noMatch: true };
  }
  let bytes = 0, stopped = false;
  const other = opts.also?.(x);
  const res = await readSource(counting(source, (n) => { bytes += n; }), format, other ?? x, opts, async () => {
    if (!opts.afterChunk || (await opts.afterChunk(bytes))) return true;
    stopped = true;
    return false;
  });
  x.rootRow();
  return { ...res, counts: [...x.counts.values()], rows: x.rows, stopped, noMatch: false };
}

function counting(source: Source, add: (n: number) => void): Source {
  return { size: source.size, async *open() { for await (const c of source.open()) { add(c.length); yield c; } } };
}
