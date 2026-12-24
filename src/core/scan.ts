// 事件 → 結構表
import { appendKey, formatPath, parsePath, type Seg } from './path.ts';
import { readSource, type RunOptions, type Source } from './source.ts';
import { LooksLikeJsonl, type Format, type Handler, type JsonError, type ScalarType } from './tokenizer.ts';

export type JsonType = 'object' | 'array' | ScalarType;
export const TYPES: JsonType[] = ['object', 'array', 'string', 'number', 'boolean', 'null'];
export const DYNAMIC_KEY_LIMIT = 200;
const SAMPLE_COUNT = 20;
const SAMPLE_CHARS = 200;

export interface Sample {
  text: string;
  type: JsonType;
  /** 含實際索引的位置，例如 orders[2].id */
  at: string;
  /** 最外層陣列中的第幾筆（從 1 開始）；不在陣列裡則為 null */
  nth: number | null;
}

export interface Row {
  path: string;
  segs: Seg[];
  count: number;
  types: Partial<Record<JsonType, number>>;
}

export interface ScanResult {
  format: Format;
  rows: Row[];
  samples: Map<string, Sample[]>;
  errors: JsonError[];
  errorCount: number;
  duplicateKeys: { count: number; paths: string[] };
}

interface StoredSample extends Sample { seq: number; line: number }

class Node {
  seg: Seg | null;
  children = new Map<string, Node>();
  elem: Node | null = null;
  dyn: Node | null = null;
  count = 0;
  types = [0, 0, 0, 0, 0, 0];
  samples: StoredSample[] = [];
  keySamples: StoredSample[] = [];
  mergedInto: Node | null = null;
  lastObject = -1;
  constructor(seg: Seg | null) { this.seg = seg; }
}

const bySeq = (a: StoredSample, b: StoredSample) => a.seq - b.seq;
const firstSamples = (a: StoredSample[], b: StoredSample[]) => [...a, ...b].sort(bySeq).slice(0, SAMPLE_COUNT);

function mergeNode(into: Node, from: Node) {
  from.mergedInto = into;
  into.count += from.count;
  from.types.forEach((n, i) => { into.types[i]! += n; });
  into.samples = firstSamples(into.samples, from.samples);
  into.keySamples = firstSamples(into.keySamples, from.keySamples);
  if (from.elem) mergeNode((into.elem ??= new Node({ t: 'elem' })), from.elem);
  if (from.dyn) collapse(into);
  if (from.dyn) mergeNode(into.dyn!, from.dyn);
  for (const [k, child] of from.children) mergeNode(childOf(into, k), child);
}

function childOf(parent: Node, k: string): Node {
  if (parent.dyn) return parent.dyn;
  let c = parent.children.get(k);
  if (c) return c;
  if (parent.children.size >= DYNAMIC_KEY_LIMIT) { collapse(parent); return parent.dyn!; }
  c = new Node({ t: 'key', k });
  parent.children.set(k, c);
  return c;
}

/** 把一個物件底下所有 key 合併成 {} */
function collapse(node: Node) {
  const dyn = (node.dyn ??= new Node({ t: 'dyn' }));
  const children = node.children;
  node.children = new Map();
  for (const [k, child] of children) {
    const first = child.samples[0];
    if (first && dyn.keySamples.length < SAMPLE_COUNT) dyn.keySamples.push({ ...first, text: k, type: 'string' });
    mergeNode(dyn, child);
  }
}

class Scanner implements Handler {
  root = new Node(null);
  duplicateCount = 0;
  duplicatePaths = new Set<string>();
  private depth = 0;
  private nodes: Node[] = [];
  private arrays: boolean[] = [];
  private indexes: number[] = [];
  private keys: string[] = [];
  private objects: number[] = [];
  private pending: Node = this.root;
  private objectId = 0;
  private seq = 0;
  private line = 0;
  private jsonl: boolean;
  private journal: { node: Node; type: number }[] = [];
  private lineDuplicates: string[] = [];
  private captures: StoredSample[] = [];
  private needComma = false;

  constructor(jsonl: boolean) { this.jsonl = jsonl; }

  /** 配方使用 {} 時，不論 key 的數量都先合併 */
  forceMerge(path: string) {
    let node = this.root;
    for (const s of parsePath(path)) {
      if (s.t === 'elem') node = node.elem ??= new Node(s);
      else if (s.t === 'dyn') { collapse(node); node = node.dyn!; }
      else if (s.t === 'key') node = childOf(node, s.k);
    }
  }

  private where(): { at: string; nth: number | null } {
    let at = '';
    let nth: number | null = null;
    for (let d = 0; d < this.depth; d++) {
      if (this.arrays[d]) {
        at += `[${this.indexes[d]}]`;
        nth ??= this.indexes[d]! + 1;
      } else at = appendKey(at, this.keys[d]!);
    }
    return { at, nth };
  }

  private enter(type: number, text: string): Node {
    const d = this.depth - 1;
    let node: Node;
    if (d < 0) node = this.root;
    else if (this.arrays[d]) {
      this.indexes[d]!++;
      node = this.nodes[d]!.elem ??= new Node({ t: 'elem' });
    } else node = this.pending;
    node.count++;
    node.types[type]!++;
    if (this.jsonl && d >= 0) this.journal.push({ node, type });
    if (this.captures.length) this.capture(type === 2 ? JSON.stringify(text) : text, type > 1);
    if (node.samples.length < SAMPLE_COUNT && d >= 0) {
      const sample: StoredSample = { text: clip(text), type: TYPES[type]!, ...this.where(), seq: this.seq++, line: this.line };
      node.samples.push(sample);
      if (type < 2) {
        this.captures.push(sample);
        this.needComma = false;
      }
    }
    return node;
  }

  private capture(text: string, isValueEnd: boolean, isClose = false) {
    const piece = (this.needComma && !isClose ? ',' : '') + text;
    this.captures = this.captures.filter((sample) => {
      sample.text += piece;
      if (sample.text.length <= SAMPLE_CHARS) return true;
      sample.text = clip(sample.text);
      return false;
    });
    this.needComma = isValueEnd;
  }

  private open(type: number, isArray: boolean) {
    const node = this.enter(type, isArray ? '[' : '{');
    const d = this.depth++;
    this.nodes[d] = node;
    this.arrays[d] = isArray;
    this.indexes[d] = -1;
    this.keys[d] = '';
    this.objects[d] = this.objectId++;
  }

  private close(text: string) {
    this.depth--;
    if (!this.captures.length) return;
    this.capture(text, true, true);
    // 這個容器自己的擷取到此結束
    const own = this.captures.at(-1);
    if (own && own.at === this.where().at) this.captures.pop();
  }

  startObject() { this.open(0, false); }
  startArray() { this.open(1, true); }
  endObject() { this.close('}'); }
  endArray() { this.close(']'); }

  key(k: string) {
    const d = this.depth - 1;
    const parent = this.nodes[d]!;
    this.keys[d] = k;
    if (this.captures.length) this.capture(`${JSON.stringify(k)}:`, false);
    const node = childOf(parent, k);
    this.pending = node;
    if (node === parent.dyn) {
      // 合併後的 key 數量不受限，為了不讓記憶體隨檔案變大，這裡不檢查重複
      if (node.keySamples.length < SAMPLE_COUNT) {
        node.keySamples.push({ text: clip(k), type: 'string', ...this.where(), seq: this.seq++, line: this.line });
      }
      return;
    }
    if (node.lastObject === this.objects[d]) this.lineDuplicates.push(this.where().at);
    node.lastObject = this.objects[d]!;
    if (!this.jsonl) this.flushDuplicates();
  }

  private flushDuplicates() {
    for (const p of this.lineDuplicates) {
      this.duplicateCount++;
      if (this.duplicatePaths.size < 10) this.duplicatePaths.add(p);
    }
    this.lineDuplicates.length = 0;
  }

  scalar(type: ScalarType, text: string) { this.enter(TYPES.indexOf(type), text); }

  commitLine() {
    this.flushDuplicates();
    this.journal.length = 0;
    this.line++;
  }

  rollbackLine() {
    const touched = new Set<Node>();
    for (const { node: original, type } of this.journal) {
      let node = original;
      while (node.mergedInto) node = node.mergedInto;
      node.count--;
      node.types[type]!--;
      touched.add(node);
    }
    for (const n of touched) {
      n.samples = n.samples.filter((s) => s.line !== this.line);
      n.keySamples = n.keySamples.filter((s) => s.line !== this.line);
    }
    if (this.journal.length) this.indexes[0]!--;
    this.journal.length = 0;
    this.lineDuplicates.length = 0;
    this.captures.length = 0;
    this.depth = 1;
    this.line++;
  }
}

function clip(s: string): string {
  return s.length > SAMPLE_CHARS ? s.slice(0, SAMPLE_CHARS) + '…' : s;
}

function toRows(root: Node): { rows: Row[]; samples: Map<string, Sample[]> } {
  const rows: Row[] = [];
  const samples = new Map<string, Sample[]>();
  const strip = (list: StoredSample[]) => list.map(({ text, type, at, nth }) => ({ text, type, at, nth }));
  const stack: { node: Node; segs: Seg[] }[] = [{ node: root, segs: [] }];
  while (stack.length) {
    const { node, segs } = stack.pop()!;
    if (node.seg && node.count === 0) continue;
    if (node.seg) {
      const path = formatPath(segs);
      const types: Row['types'] = {};
      node.types.forEach((n, i) => { if (n) types[TYPES[i]!] = n; });
      rows.push({ path, segs, count: node.count, types });
      samples.set(path, strip(node.samples));
      if (node.seg.t === 'dyn') {
        const keySegs: Seg[] = [...segs, { t: 'dynkey' }];
        const keyPath = formatPath(keySegs);
        rows.push({ path: keyPath, segs: keySegs, count: node.count, types: { string: node.count } });
        samples.set(keyPath, strip(node.keySamples));
      }
    }
    const next = [...node.children.values()];
    if (node.elem) next.push(node.elem);
    if (node.dyn) next.push(node.dyn);
    for (let i = next.length - 1; i >= 0; i--) stack.push({ node: next[i]!, segs: [...segs, next[i]!.seg!] });
  }
  return { rows, samples };
}

export async function scan(
  source: Source, format: Format, opts: RunOptions & { mergePaths?: string[] } = {},
): Promise<ScanResult> {
  const scanner = new Scanner(format === 'jsonl');
  for (const p of opts.mergePaths ?? []) scanner.forceMerge(p);
  try {
    const { errors, errorCount } = await readSource(source, format, scanner, opts);
    return {
      format, ...toRows(scanner.root), errors, errorCount,
      duplicateKeys: { count: scanner.duplicateCount, paths: [...scanner.duplicatePaths] },
    };
  } catch (e) {
    if (e instanceof LooksLikeJsonl) return scan(source, 'jsonl', opts);
    throw e;
  }
}
