import type { Mask } from './mask.ts';
import { baseOf } from './names.ts';
import { formatPath, isPrefix, joinPath, parsePath } from './path.ts';
import { both, textOf, type Text } from './text.ts';
import { NUMBER, wherePath, likeText } from './where.ts';

/** path 是從最外層開始的完整路徑 */
export interface FieldRule {
  path: string;
  /** 保留層級時的新 key 名稱 */
  key?: string;
  /** 攤平或表格時的欄位名稱；沒有設定就自動產生 */
  column?: string;
  mask?: Mask;
}
export type Indent = '2' | '4' | 'tab' | 'min';
export interface Output {
  format: 'json' | 'jsonl' | 'csv';
  shape: 'nested' | 'flat';
  indent: Indent;
  /** 攤平時輸出哪一份清單（最外層）；沒有設定就用第一份 */
  list?: string;
  /** 攤平時每一筆是哪一層；沒有設定就是 list */
  level?: string;
  bom?: boolean;
  /** CSV：在可能被當成公式的文字前加上 ' */
  escapeFormula?: boolean;
}
export interface Recipe { version: 2; name: string; fields: FieldRule[]; where: string; output: Output }

/** 列出所有讓設定不能使用的問題 */
export function checkRecipe(r: Recipe): Text[] {
  const issues: Text[] = [];
  const seen = new Set<string>();
  for (const f of r.fields) {
    let path: string;
    try {
      const segs = parsePath(f.path);
      path = formatPath(segs);
      const at = segs.findIndex((s) => s.t === 'dynkey');
      if (at >= 0 && (at !== segs.length - 1 || segs[at - 1]?.t !== 'dyn')) issues.push(both(`$key 只能用在 {} 底下：${f.path}`, `$key can only be used under {}: ${f.path}`));
    } catch (e) { issues.push(textOf(e)); continue; }
    if (seen.has(path)) issues.push(both(`路徑重複：${path || '（整份）'}`, `Duplicate path: ${path || '(whole file)'}`));
    seen.add(path);
    if (f.mask?.type === 'alias' && !f.mask.group) issues.push(both(`${f.path} 的代號開頭不可空白`, `The alias prefix for ${f.path} can’t be empty`));
    if (f.mask?.type === 'partial' && !(Number.isInteger(f.mask.keepLast) && f.mask.keepLast >= 0)) issues.push(both(`${f.path} 的保留字數必須是 0 以上的整數`, `Characters to keep for ${f.path} must be a whole number, 0 or more`));
  }
  return issues;
}

/** JSONL 一行一筆，所以保留層級時選到的 key 必須都在同一份清單裡 */
export function jsonlProblem(r: Recipe, rootIsList: boolean): Text | '' {
  if (r.output.shape === 'flat' && r.fields.length) return '';
  const bases = new Set(r.fields.map((f) => baseOf(parsePath(f.path))));
  if (!r.fields.length) return rootIsList ? '' : both('JSONL 一行一筆，請先選同一份清單裡的 key', 'JSONL is one record per line. Select keys from one list first');
  return bases.size === 1 && !bases.has('') ? '' : both('JSONL 一行一筆，選到的 key 必須在同一份清單裡', 'JSONL is one record per line, so all selected keys must be in the same list');
}

/** 不擋匯出，但應該讓使用者知道的事 */
export function recipeWarnings(r: Recipe): Text[] {
  if (r.output.format === 'csv' || r.output.shape !== 'nested' || !r.fields.some((f) => f.mask)) return [];
  const masked = new Set(r.fields.filter((f) => f.mask).map((f) => f.path));
  const open = new Set(r.fields.flatMap((f) => {
    const segs = parsePath(f.path);
    return segs.flatMap((s, i) => { const key = formatPath([...segs.slice(0, i + 1), { t: 'dynkey' }]); return s.t === 'dyn' && !masked.has(key) ? [formatPath(segs.slice(0, i + 1))] : []; });
  }));
  return open.size ? [both(`{} 位置的原始 key 會直接輸出，沒有脫敏：${[...open].join('、')}`, `Original keys at {} are output as they are, not masked: ${[...open].join(', ')}`)] : [];
}

const OLD_OPS = ['eq', 'ne', 'contains', 'gt', 'lt', 'exists', 'empty'];

/** 第 1 版配方：路徑相對於紀錄路徑、條件是清單 */
function fromVersion1(raw: any, bad: (what: string) => never): Recipe {
  if (typeof raw.recordPath !== 'string') bad('缺少 recordPath');
  const record = parsePath(raw.recordPath);
  const list = baseOf(record);
  const fields = raw.fields.map((f: any): FieldRule => {
    if (typeof f?.path !== 'string' || typeof f.as !== 'string') bad('每個欄位都要有 path 與 as');
    return { path: joinPath(raw.recordPath, f.path), ...(f.as && { key: f.as, column: f.as }), ...maskOf(f, bad) };
  });
  if (raw.filters != null && !Array.isArray(raw.filters)) bad('filters');
  const where = (raw.filters ?? []).map((f: any): string => {
    if (typeof f?.path !== 'string' || !OLD_OPS.includes(f.op)) bad('過濾條件');
    const path = wherePath([...record, ...parsePath(f.path)]);
    if (f.op === 'exists') return `${path} IS NOT NULL`;
    if (f.op === 'empty') return `${path} IS NULL`;
    if (typeof f.value !== 'string') bad(`${f.path} 的過濾條件缺少 value`);
    const text = f.value.replaceAll("'", "''"), value = NUMBER.test(f.value.trim()) ? f.value.trim() : `'${text}'`;
    if (f.op === 'contains') return `${path} LIKE '%${likeText(text)}%'`;
    return `${path} ${{ eq: '=', ne: '!=', gt: '>', lt: '<' }[f.op as 'eq']} ${value}`;
  }).join(' AND ');
  return { version: 2, name: '', fields, where, output: { ...outputOf(raw, bad), ...(list && { list }), ...(raw.recordPath !== list && list && { level: formatPath(record) }) } };
}

function maskOf(f: any, bad: (what: string) => never): { mask?: Mask } {
  if (f.mask == null) return {};
  const m = f.mask;
  // 看不懂的脫敏方式必須擋下，不能當成沒有脫敏
  const mask: Mask = m.type === 'alias' && typeof m.group === 'string' ? { type: 'alias', group: m.group }
    : m.type === 'partial' && Number.isInteger(m.keepLast) && m.keepLast >= 0 ? { type: 'partial', keepLast: m.keepLast }
    : m.type === 'redact' ? { type: 'redact' }
    : bad(`${f.path} 的脫敏設定`);
  return { mask };
}

function outputOf(raw: any, bad: (what: string) => never): Output {
  const o = raw.output ?? {};
  if (!['json', 'jsonl', 'csv'].includes(o.format)) bad('output.format');
  if (!['flat', 'nested'].includes(o.shape)) bad('output.shape');
  if (o.indent != null && !['2', '4', 'tab', 'min'].includes(o.indent)) bad('output.indent');
  return { format: o.format, shape: o.shape, indent: o.indent ?? '2', bom: o.bom !== false, escapeFormula: o.escapeFormula === true };
}

/** 讀入配方檔。配方很小，也不含資料，所以可以使用 JSON.parse。 */
export function parseRecipe(text: string): Recipe {
  let raw: any;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('配方不是合法的 JSON'); }
  const bad = (what: string): never => { throw new Error(`配方格式錯誤：${what}`); };
  if (!raw || typeof raw !== 'object') bad('最外層必須是物件');
  if (raw.version !== 1 && raw.version !== 2) bad(`不支援的版本 ${String(raw.version)}`);
  if (!Array.isArray(raw.fields)) bad('缺少 fields');
  const name = typeof raw.name === 'string' ? raw.name : '';
  let recipe: Recipe;
  if (raw.version === 1) recipe = { ...fromVersion1(raw, bad), name };
  else {
    if (raw.where != null && typeof raw.where !== 'string') bad('where');
    const fields = raw.fields.map((f: any): FieldRule => {
      if (typeof f?.path !== 'string') bad('每個欄位都要有 path');
      for (const k of ['key', 'column']) if (f[k] != null && typeof f[k] !== 'string') bad(`${f.path} 的 ${k}`);
      return { path: formatPath(parsePath(f.path)), ...(f.key && { key: f.key }), ...(f.column && { column: f.column }), ...maskOf(f, bad) };
    });
    const o = raw.output ?? {};
    for (const k of ['list', 'level']) if (o[k] != null) { if (typeof o[k] !== 'string') bad(`output.${k}`); parsePath(o[k]); }
    if (o.level && !isPrefix(parsePath(o.list ?? ''), parsePath(o.level))) bad('output.level 必須在 output.list 底下');
    recipe = { version: 2, name, fields, where: raw.where ?? '', output: { ...outputOf(raw, bad), ...(o.list && { list: o.list }), ...(o.level && { level: o.level }) } };
  }
  const issue = checkRecipe(recipe)[0];
  if (issue) bad(issue.zh);
  return recipe;
}
