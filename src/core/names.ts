// 清單、分組與輸出名稱
import { formatPath, isPrefix, parsePath, type Seg } from './path.ts';
import type { FieldRule, Recipe } from './recipe.ts';
import type { FieldRef } from './where.ts';

const isList = (s: Seg) => s.t === 'elem' || s.t === 'dyn';
/** 路徑經過的每一層清單，由外到內，例如 orders[]、orders[].items[] */
export const listsOf = (segs: readonly Seg[]): string[] => segs.flatMap((s, i) => (isList(s) ? [formatPath(segs.slice(0, i + 1))] : []));
/** 最外層的清單；不在清單裡時是空字串 */
export const baseOf = (segs: readonly Seg[]): string => { const i = segs.findIndex(isList); return i < 0 ? '' : formatPath(segs.slice(0, i + 1)); };

export interface Pick { rule: FieldRule; segs: Seg[] }
export const toPicks = (fields: readonly FieldRule[]): Pick[] => fields.map((rule) => ({ rule, segs: parsePath(rule.path) }));

/** 攤平時一次輸出一組：同一份最外層清單的 key，加上不在任何清單裡的 key */
export interface Group { base: string; picks: Pick[]; levels: string[] }
export function groupsOf(picks: readonly Pick[], where: readonly FieldRef[]): Group[] {
  const all = [...new Set(picks.map((p) => baseOf(p.segs)))];
  const bases = all.some(Boolean) ? all.filter(Boolean) : all;
  return bases.map((base) => {
    const mine = picks.filter((p) => { const b = baseOf(p.segs); return b === base || b === ''; });
    const under = [...mine.map((p) => p.segs), ...where.map((f) => f.segs)].filter((s) => base && baseOf(s) === base);
    return { base, picks: mine, levels: base ? [...new Set([base, ...under.flatMap(listsOf)])] : [''] };
  });
}

/** 這份配方實際怎麼輸出。group 是攤平時的那一份清單；保留層級時是 null。 */
export interface Plan { picks: Pick[]; csv: boolean; group: Group | null; level: string }
export function planOf(recipe: Recipe, where: readonly FieldRef[]): Plan {
  const picks = toPicks(recipe.fields), { output } = recipe;
  const csv = output.format === 'csv';
  if (!picks.length || (!csv && output.shape === 'nested')) return { picks, csv, group: null, level: '' };
  const groups = groupsOf(picks, where);
  const group = groups.find((g) => g.base === output.list) ?? groups[0]!;
  return { picks, csv, group, level: output.level !== undefined && group.levels.includes(output.level) ? output.level : group.base };
}

/** 條件用到兩份以上的清單時無法一起比對；只用到一份時，只過濾那一份 */
export const usedBases = (where: readonly FieldRef[]): string[] => [...new Set(where.map((f) => baseOf(f.segs)))].filter(Boolean);
export const canTest = (where: readonly FieldRef[], base: string): boolean => where.length > 0 && usedBases(where).every((b) => b === base);

export function unique(name: string, used: Set<string>): string {
  let out = name;
  for (let i = 2; used.has(out); i++) out = `${name}_${i}`;
  used.add(out);
  return out;
}

const keysOf = (segs: readonly Seg[]) => segs.flatMap((s) => (s.t === 'key' ? [s.k] : s.t === 'dynkey' ? ['key'] : []));
export const lastName = (segs: readonly Seg[]): string => keysOf(segs).at(-1) || 'value';

/** 攤平的名稱：清單以下的每一層接起來；清單以外的 key 以 root 開頭。指定過的名稱優先。 */
export function flatNames(group: Group): string[] {
  const used = new Set<string>();
  const base = parsePath(group.base);
  const auto = ({ rule, segs }: Pick) => {
    const own = isPrefix(base, segs);
    const ks = keysOf(own ? segs.slice(base.length) : segs);
    const last = rule.key || ks.at(-1) || lastName(segs);
    return [...(own ? [] : ['root']), ...ks.slice(0, -1), last].join('_');
  };
  const out: string[] = [];
  group.picks.forEach((p, i) => { if (!p.rule.column) out[i] = unique(auto(p), used); });
  group.picks.forEach((p, i) => { if (p.rule.column) out[i] = unique(p.rule.column, used); });
  return out;
}

/** 要輸出的 key 排成的樹。保留層級時照這棵樹取出，順序以原始資料為準。 */
export interface OutNode {
  children: Map<string, OutNode>;
  elem: OutNode | null;
  dyn: OutNode | null;
  /** 選到的就是這個位置 */
  pick: Pick | null;
  /** 整個內容都輸出 */
  whole: boolean;
  name: string;
  /** 這個 key 的設定來自哪個選取；純值陣列的設定掛在它的 key 上 */
  held: Pick | null;
}
const node = (): OutNode => ({ children: new Map(), elem: null, dyn: null, pick: null, whole: false, name: '', held: null });
export const WHOLE_OUT: OutNode = { ...node(), whole: true };
export const hasInner = (n: OutNode) => n.children.size > 0 || !!n.elem || !!n.dyn;

export function outTree(picks: readonly Pick[]): OutNode {
  const root = node();
  for (const p of picks) {
    let n = root;
    for (const s of p.segs) {
      if (s.t === 'dynkey') continue; // 保留層級時，動態 key 本來就在結果裡
      if (s.t === 'elem') n = n.elem ??= node();
      else if (s.t === 'dyn') n = n.dyn ??= node();
      else { let c = n.children.get(s.k); if (!c) n.children.set(s.k, (c = node())); n = c; }
    }
    if (p.segs.at(-1)?.t !== 'dynkey') n.pick = p;
  }
  const finish = (n: OutNode) => {
    n.whole = !!n.pick && !hasInner(n);
    const used = new Set<string>();
    for (const c of n.children.values()) {
      let h: OutNode = c;
      while (!h.pick && h.elem && !h.children.size && !h.dyn) h = h.elem;
      c.held = h.pick;
    }
    for (const [k, c] of n.children) if (!c.held?.rule.key) c.name = unique(k, used);
    for (const c of n.children.values()) if (c.held?.rule.key) c.name = unique(c.held.rule.key, used);
    for (const c of [...n.children.values(), n.elem, n.dyn]) if (c) finish(c);
  };
  finish(root);
  return root;
}
