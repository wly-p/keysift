// 選取：點 key 選整包、單獨拿掉、表格時展開。整包只記一筆，拿掉裡面的 key 時才拆開。
import { formatPath, type Seg } from './path.ts';
import type { FieldRule } from './recipe.ts';
import type { Row } from './scan.ts';

const isKeyName = (path: string) => path.endsWith('.$key');
/** p 是不是 path 的上層 */
const above = (p: string, path: string) => path.length > p.length && path.startsWith(p) && /[.[{]/.test(path[p.length]!);
const custom = (f: FieldRule) => !!(f.key || f.column || f.mask);

export class Selection {
  private rows = new Map<string, Row>();
  private kids = new Map<string, string[]>();
  constructor(rows: readonly Row[]) {
    for (const r of rows) {
      this.rows.set(r.path, r);
      if (!r.segs.length) continue;
      const parent = formatPath(r.segs.slice(0, -1) as Seg[]);
      const list = this.kids.get(parent);
      if (list) list.push(r.path); else this.kids.set(parent, [r.path]);
    }
  }
  /** 下一層；動態 key 的名稱保留層級時本來就會輸出，不算 */
  private under(path: string): string[] { return (this.kids.get(path) ?? []).filter((k) => !isKeyName(k)); }

  /** 只會是陣列的 key，選取時一律記成它的元素，例如 orders[]，條件與表格才對得上 */
  canon(path: string): string {
    const types = Object.keys(this.rows.get(path)?.types ?? {});
    return types.includes('array') && types.every((t) => t === 'array' || t === 'null') && this.rows.has(path + '[]') ? path + '[]' : path;
  }

  /** 裡面另外列出 key 的整包：只剩改過的名稱有作用，輸出的是裡面列出的 key */
  private shells(fields: readonly FieldRule[]): Set<string> {
    const out = new Set<string>();
    for (const f of fields) {
      const segs = this.rows.get(f.path)?.segs ?? [];
      for (let i = 1; i < segs.length; i++) out.add(formatPath(segs.slice(0, i)));
    }
    return out;
  }
  private wholes(fields: readonly FieldRule[]): Set<string> { const s = this.shells(fields); return new Set(fields.map((f) => f.path).filter((p) => !s.has(p))); }

  /** 所有算是選到的路徑：自己被選、上層整包被選，或下一層全部被選 */
  covered(fields: readonly FieldRule[]): Set<string> {
    const own = this.wholes(fields), out = new Set(own);
    const visit = (path: string, inside: boolean): boolean => {
      const on = inside || own.has(path), kids = this.under(path);
      // 每一個都要走到，不能提早停
      const all = kids.map((k) => visit(k, on)).every(Boolean);
      const yes = on || (kids.length > 0 && all);
      if (yes && path) out.add(path);
      return yes;
    };
    visit('', false);
    return out;
  }

  private parts(path: string, keep: ReadonlyMap<string, FieldRule | null>): FieldRule[] {
    return this.under(path).flatMap((k) => {
      const mine = keep.get(k);
      if (mine !== undefined) return mine ? [mine] : [];
      return [...keep.keys()].some((x) => above(k, x)) ? this.parts(k, keep) : [{ path: this.canon(k) }];
    });
  }
  /** 把整包拆開：keep 裡的 key 換成它的設定（null 就是拿掉），其他盡量維持整包；整包改過的名稱留著 */
  private split(f: FieldRule, keep: ReadonlyMap<string, FieldRule | null>): FieldRule[] {
    const parts = this.parts(f.path, keep);
    return f.key && parts.length ? [f, ...parts] : parts;
  }

  remove(fields: readonly FieldRule[], at: string): FieldRule[] {
    const path = this.canon(at), wholes = this.wholes(fields), before = this.shells(fields);
    const left = fields.flatMap((f) => (f.path === path || above(path, f.path) ? [] : above(f.path, path) && wholes.has(f.path) ? this.split(f, new Map([[path, null]])) : [f]));
    // 裡面全部拿掉後，只剩名稱的整包也要拿掉，不然會變成輸出整包
    const after = this.shells(left);
    return left.filter((f) => !before.has(f.path) || after.has(f.path));
  }

  toggle(fields: readonly FieldRule[], at: string): FieldRule[] {
    const path = this.canon(at);
    if (isKeyName(path)) return fields.some((f) => f.path === path) ? this.remove(fields, path) : this.own(fields, path);
    if (this.covered(fields).has(path)) return this.remove(fields, path);
    const self = fields.find((f) => f.path === path) ?? { path };
    // 改過名或脫敏的 key 要保留設定，不能因為改選整包就輸出原值
    const shells = this.shells(fields);
    const kept = fields.filter((f) => above(path, f.path) && custom(f));
    const names = kept.filter((f) => shells.has(f.path)), rules = kept.filter((f) => !shells.has(f.path));
    const others = fields.filter((f) => f.path !== path && !above(path, f.path));
    if (!kept.length) return [...others, self];
    const out = this.split(self, new Map(rules.map((f) => [f.path, f])));
    // 裡面改過名的整包：已經單獨列出就換上名稱，否則補回只剩名稱的那一筆
    const named = rules.length ? out : this.split(self, new Map(names.map((f) => [f.path, f])));
    const have = new Set(named.map((f) => f.path));
    return [...others, ...named.map((f) => names.find((x) => x.path === f.path) ?? f), ...names.filter((f) => !have.has(f.path))];
  }

  /** 讓這個 key 有自己的設定，才能單獨改名或脫敏 */
  own(fields: readonly FieldRule[], path: string): FieldRule[] {
    if (fields.some((f) => f.path === path)) return [...fields];
    const wholes = this.wholes(fields);
    const out = fields.flatMap((f) => (above(f.path, path) && wholes.has(f.path) ? this.split(f, new Map([[path, { path }]])) : [f]));
    return out.some((f) => f.path === path) ? out : [...out, { path }];
  }

  /** 攤平與表格：整包展開成一欄一欄 */
  leaves(fields: readonly FieldRule[]): FieldRule[] {
    const shells = this.shells(fields);
    const deep = (path: string): FieldRule[] => { const kids = this.under(path); return kids.length ? kids.flatMap(deep) : [{ path }]; };
    return fields.flatMap((f) => (shells.has(f.path) ? [] : f.mask || !this.under(f.path).length ? [f] : deep(f.path)));
  }
}
