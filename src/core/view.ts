// 事件 → 畫面上的 JSON 行。只保留前面一部分，供瀏覽與點選。
import { appendKey } from './path.ts';
import type { JsonType } from './scan.ts';
import { readSource, type RunOptions, type Source } from './source.ts';
import type { Format, Handler, ScalarType } from './tokenizer.ts';

export const MAX_LINES = 50_000;
const MAX_VALUE = 2000;

export interface Line {
  depth: number;
  key: string | null;
  /** 這個值的路徑；結尾括號沒有路徑 */
  path: string | null;
  /** 點 key 時要選取的路徑 */
  pick: string | null;
  type: JsonType | 'close';
  /** 純量的原文；太長時截斷 */
  text: string;
  cut: boolean;
  comma: boolean;
  /** key 與值在檔案中的位元組位置，供顯示原樣與取代使用 */
  keyAt: number;
  at: number;
  /** 屬於哪一份最外層清單的第幾個（從 0 開始）；不在清單裡是 null */
  list: string | null;
  nth: number;
}
export interface View {
  lines: Line[];
  truncated: boolean;
  /** 顯示到檔案的哪個位元組 */
  end: number;
  /** 每一份清單顯示了幾個 */
  items: Record<string, number>;
}

interface Frame { isArray: boolean; path: string; line: number; count: number; dynamic: boolean }

class ViewBuilder implements Handler {
  lines: Line[] = [];
  private frames: Frame[] = [];
  private pendingKey = '';
  private keyAt = -1;
  private committed = 0;
  private list: string | null = null;
  private nth = -1;
  private listDepth = -1;
  items: Record<string, number> = {};
  private jsonl: boolean;
  private dynamicParents: Set<string>;
  constructor(jsonl: boolean, dynamicParents: Set<string>) { this.jsonl = jsonl; this.dynamicParents = dynamicParents; }

  private add(type: JsonType, text: string, at: number): Line {
    const f = this.frames.at(-1);
    if (f && (f.isArray || f.dynamic) && (this.listDepth < 0 || this.listDepth === this.frames.length)) {
      this.listDepth = this.frames.length;
      this.list = f.path + (f.isArray ? '[]' : '{}');
      this.nth = this.items[this.list] ?? 0;
      this.items[this.list] = this.nth + 1;
    }
    const container = type === 'object' || type === 'array';
    let key: string | null = null, path = '', pick: string | null = null;
    if (f) {
      const first = f.count++ === 0;
      if (!first && !(this.jsonl && this.frames.length === 1)) this.lines.at(-1)!.comma = true;
      if (f.isArray) {
        path = f.path + '[]';
        // 純量陣列：點 key 等於選每個元素，才能設定脫敏
        const owner = this.lines[f.line];
        if (first && !container && owner?.pick === f.path) owner.pick = path;
      } else {
        key = this.pendingKey;
        path = f.dynamic ? f.path + '{}' : appendKey(f.path, key);
        pick = f.dynamic && container ? path + '.$key' : path;
      }
    }
    const depth = this.frames.length - (this.jsonl ? 1 : 0);
    const line: Line = { depth, key, path, pick, type, text: text.slice(0, MAX_VALUE), cut: text.length > MAX_VALUE, comma: false, keyAt: key === null ? -1 : this.keyAt, at, list: this.list, nth: this.nth };
    this.lines.push(line);
    return line;
  }

  private open(isArray: boolean, at = -1) {
    if (this.jsonl && !this.frames.length) { this.frames.push({ isArray, path: '', line: -1, count: 0, dynamic: false }); return; }
    const line = this.add(isArray ? 'array' : 'object', isArray ? '[' : '{', at);
    this.frames.push({ isArray, path: line.path!, line: this.lines.length - 1, count: 0, dynamic: !isArray && this.dynamicParents.has(line.path!) });
  }

  private close(text: string, at = -1) {
    if (this.listDepth === this.frames.length) { this.listDepth = -1; this.list = null; this.nth = -1; }
    const f = this.frames.pop()!;
    if (f.line < 0) return;
    if (!f.count) { this.lines[f.line]!.text += text; return; }
    this.lines.push({ depth: this.frames.length - (this.jsonl ? 1 : 0), key: null, path: null, pick: null, type: 'close', text, cut: false, comma: false, keyAt: -1, at, list: this.list, nth: this.nth });
  }

  startObject(at?: number) { this.open(false, at); }
  startArray(at?: number) { this.open(true, at); }
  endObject(at?: number) { this.close('}', at); }
  endArray(at?: number) { this.close(']', at); }
  key(k: string, at = -1) { this.pendingKey = k; this.keyAt = at; }
  scalar(type: ScalarType, text: string, at = -1) { this.add(type, text, at); }
  commitLine() { this.committed = this.lines.length; }
  rollbackLine() {
    if (this.lines.length > this.committed) this.items['[]']!--;
    this.lines.length = this.committed;
    this.frames.length = 1;
  }
}

export async function buildView(source: Source, format: Format, dynamicParents: Set<string>, opts: RunOptions = {}): Promise<View> {
  const b = new ViewBuilder(format === 'jsonl', dynamicParents);
  await readSource(source, format, b, { signal: opts.signal }, () => b.lines.length <= MAX_LINES);
  const truncated = b.lines.length > MAX_LINES;
  const next = b.lines[MAX_LINES];
  const end = next ? (next.keyAt >= 0 ? next.keyAt : next.at) : source.size;
  if (truncated) b.lines.length = MAX_LINES;
  return { lines: b.lines, truncated, end, items: b.items };
}
