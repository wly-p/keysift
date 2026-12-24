import { Num, type Value } from './value.ts';

export type Mask =
  | { type: 'alias'; group: string }
  | { type: 'partial'; keepLast: number }
  | { type: 'redact' };

export const REDACTED = '***';

export function partial(text: string, keepLast: number): string {
  const chars = Array.from(text);
  if (chars.length <= keepLast) return '*'.repeat(chars.length);
  const hidden = chars.length - keepLast;
  return '*'.repeat(hidden) + chars.slice(hidden).join('');
}

/** 假名對照表只存在記憶體，每次預覽或匯出都重新開始，兩邊的編號才會一致 */
export class Masker {
  private groups = new Map<string, Map<string, string>>();

  apply(v: Value, mask: Mask): Value {
    if (v === null) return null;
    let text: string;
    if (typeof v === 'string') text = v;
    else if (v instanceof Num) text = v.text;
    else if (typeof v === 'boolean') text = String(v);
    else return REDACTED; // 同一路徑偶爾出現物件或陣列時，寧可整個遮掉也不要外洩
    if (mask.type === 'redact') return REDACTED;
    if (mask.type === 'partial') return partial(text, mask.keepLast);
    let table = this.groups.get(mask.group);
    if (!table) this.groups.set(mask.group, (table = new Map()));
    let alias = table.get(text);
    if (!alias) table.set(text, (alias = `${mask.group}_${String(table.size + 1).padStart(3, '0')}`));
    return alias;
  }
}
