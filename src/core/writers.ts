// 紀錄與層級 → JSON、JSONL、CSV 文字，或畫面上的行
import { extract, type Cell, type ExtractResult, type Out } from './extract.ts';
import { flatNames, planOf, type Plan } from './names.ts';
import type { Indent, Recipe } from './recipe.ts';
import type { RunOptions, Source } from './source.ts';
import type { Format } from './tokenizer.ts';
import { MISSING, Num, stringify, type Value } from './value.ts';
import { parseWhere, type Known } from './where.ts';

export const UNITS: Record<Indent, string | null> = { '2': '  ', '4': '    ', tab: '\t', min: null };

export function cellText(v: Cell): string {
  if (v === MISSING || v === null) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Num) return v.text;
  return stringify(v as Value);
}
export const isFormula = (v: unknown): v is string => typeof v === 'string' && /^[=+\-@]/.test(v);
const quote = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);

/** 清單與物件展開成一層一層，讓攤平與保留層級的縮排一致 */
function writeValue(out: Out, v: Value, key: string | null, path: string | null) {
  const list = Array.isArray(v);
  if (!list && !(v instanceof Map)) { out.value(stringify(v), key, path); return; }
  out.open(list, key, path);
  if (list) for (const x of v) writeValue(out, x, null, null);
  else for (const [k, x] of v) writeValue(out, x, k, null);
  out.close();
}
function writeRow(out: Out, names: string[], paths: string[], cells: Cell[]) {
  out.open(false, null, null);
  cells.forEach((v, i) => { if (v !== MISSING) writeValue(out, v as Value, names[i]!, paths[i]!); });
  out.close();
}

export class TextWriter implements Out {
  records = 0;
  formulaCells = 0;
  private counts: number[] = [];
  private unit: string | null;
  private names: string[];
  private paths: string[];
  private recipe: Recipe;
  private flat: boolean;
  private emit: (s: string) => void;
  constructor(recipe: Recipe, plan: Plan, emit: (s: string) => void) {
    this.recipe = recipe;
    this.emit = emit;
    this.flat = plan.group !== null;
    this.names = plan.group ? flatNames(plan.group) : [];
    this.paths = plan.group ? plan.group.picks.map((p) => p.rule.path) : [];
    this.unit = recipe.output.format === 'json' ? UNITS[recipe.output.indent] : null;
  }

  begin() {
    const { format, bom } = this.recipe.output;
    if (format === 'csv') this.emit((bom === false ? '' : '\uFEFF') + this.csvLine(this.names));
    else if (format === 'json' && this.flat) this.open(true, null);
  }
  end() {
    if (this.recipe.output.format !== 'json') return;
    if (this.flat) this.close();
    this.emit('\n');
  }

  private lead(key: string | null) {
    const depth = this.counts.length;
    if (depth) {
      if (this.counts[depth - 1]!++) this.emit(',');
      if (this.unit !== null) this.emit('\n' + this.unit.repeat(depth));
    }
    if (key !== null) this.emit(JSON.stringify(key) + (this.unit === null ? ':' : ': '));
  }
  private ends: string[] = [];
  open(isArray: boolean, key: string | null) {
    this.lead(key);
    this.emit(isArray ? '[' : '{');
    this.counts.push(0);
    this.ends.push(isArray ? ']' : '}');
  }
  close() {
    const n = this.counts.pop();
    this.emit((n && this.unit !== null ? '\n' + this.unit.repeat(this.counts.length) : '') + this.ends.pop());
  }
  value(json: string, key: string | null) { this.lead(key); this.emit(json); }
  record(done: boolean) { if (done) { this.records++; this.emit('\n'); } }

  row(cells: Cell[]) {
    const { format } = this.recipe.output;
    if (format === 'csv') { this.records++; this.emit(this.csvLine(cells)); return; }
    writeRow(this, this.names, this.paths, cells);
    if (format === 'jsonl') this.record(true); else this.records++;
  }

  private csvLine(cells: Cell[]): string {
    const parts = cells.map((v) => {
      const text = cellText(v);
      if (!isFormula(v)) return quote(text);
      this.formulaCells++;
      return quote(this.recipe.output.escapeFormula ? `'${text}` : text);
    });
    // 單一欄位又是空值時，空行會被當成沒有資料，所以寫成 ""
    return (parts.length === 1 && parts[0] === '' ? '""' : parts.join(',')) + '\r\n';
  }
}

/** 結果預覽的一行，內容和複製出來的一樣 */
export interface OutLine { depth: number; key: string | null; text: string; comma: boolean; path: string | null }

const LONG = 500;
export class LineWriter implements Out {
  lines: OutLine[] = [];
  cells: (string | null)[][] = [];
  formulaCells = 0;
  private stack: { count: number; last: OutLine | null; isArray: boolean; at: OutLine | null }[] = [];
  private flat: boolean;
  private names: string[];
  private paths: string[];
  private csv: boolean;
  private maxLines: number;
  private maxRows: number;
  constructor(recipe: Recipe, plan: Plan, maxLines: number, maxRows: number) {
    this.csv = recipe.output.format === 'csv';
    this.flat = plan.group !== null;
    this.names = plan.group ? flatNames(plan.group) : [];
    this.paths = plan.group ? plan.group.picks.map((p) => p.rule.path) : [];
    this.maxLines = maxLines;
    this.maxRows = maxRows;
  }
  get full() { return this.csv ? this.cells.length >= this.maxRows : this.lines.length > this.maxLines; }
  begin() { if (this.flat && !this.csv) this.open(true, null, null); }
  end() { if (this.flat && !this.csv) this.close(); }

  private add(text: string, key: string | null, path: string | null, depth = this.stack.length): OutLine {
    const line: OutLine = { depth, key, text: text.length > LONG ? text.slice(0, LONG) + '…' : text, comma: false, path };
    if (this.lines.length <= this.maxLines) this.lines.push(line);
    return line;
  }
  private next(text: string, key: string | null, path: string | null): OutLine {
    const top = this.stack.at(-1);
    if (top?.last) top.last.comma = true;
    const line = this.add(text, key, path);
    if (top) { top.count++; top.last = line; }
    return line;
  }
  open(isArray: boolean, key: string | null, path: string | null) {
    const at = this.next(isArray ? '[' : '{', key, path);
    this.stack.push({ count: 0, last: null, isArray, at });
  }
  close() {
    const f = this.stack.pop()!, end = f.isArray ? ']' : '}';
    if (!f.count) { f.at!.text += end; return; }
    const line = this.add(end, null, null);
    const top = this.stack.at(-1);
    if (top) top.last = line; // 逗號接在結尾括號後面
  }
  value(json: string, key: string | null, path: string | null) { this.next(json, key, path); }
  row(cells: Cell[]) {
    if (!this.csv) { if (!this.full) writeRow(this, this.names, this.paths, cells); return; }
    if (this.full) return;
    this.cells.push(cells.map((v) => {
      if (isFormula(v)) this.formulaCells++;
      if (v === MISSING) return '';
      const text = v === null ? null : cellText(v);
      return text && text.length > LONG ? text.slice(0, LONG) + '…' : text;
    }));
  }
}

export interface ExportResult extends ExtractResult { records: number; formulaCells: number; bytes: number }
export interface ExtractOptions extends RunOptions { known?: Known; duplicates?: boolean; cache?: Map<string, Value> }

export async function exportTo(
  source: Source, format: Format, recipe: Recipe,
  sink: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>, opts: ExtractOptions = {},
): Promise<ExportResult> {
  let parts: string[] = [];
  const plan = planOf(recipe, parseWhere(recipe.where, opts.known ?? null).fields);
  const writer = new TextWriter(recipe, plan, (s) => { parts.push(s); });
  const encoder = new TextEncoder();
  let bytes = 0;
  const flush = async () => {
    if (!parts.length) return;
    const data = encoder.encode(parts.join(''));
    parts = [];
    bytes += data.length;
    if (data.length) await sink(data);
  };
  writer.begin();
  const res = await extract(source, format, recipe, writer, { ...opts, afterChunk: async () => { await flush(); return true; } });
  writer.end();
  await flush();
  return { ...res, records: writer.records, formulaCells: writer.formulaCells, bytes };
}
