// 一筆紀錄的內容。數字保留原始文字；物件用 Map 以保留順序，也避開 __proto__ 之類的特殊 key。
export class Num {
  text: string;
  constructor(text: string) { this.text = text; }
}
/** 規則要求更深的內容，但這裡實際上是單一值 */
export const MISMATCH = Symbol('mismatch');
export const MISSING = Symbol('missing');

export type Value = string | boolean | null | Num | Value[] | Map<string, Value> | typeof MISMATCH;

export function stringify(v: Value): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (v === null || v === MISMATCH) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof Num) return v.text;
  if (Array.isArray(v)) return `[${v.map(stringify).join(',')}]`;
  let out = '';
  for (const [k, x] of v as Map<string, Value>) out += `${out ? ',' : ''}${JSON.stringify(k)}:${stringify(x)}`;
  return `{${out}}`;
}
