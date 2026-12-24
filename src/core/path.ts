import { TextError } from './text.ts';

// 路徑：一個 key 的位置。陣列索引寫成 []，動態 key 寫成 {}，動態 key 本身是 $key。
export type Seg =
  | { t: 'key'; k: string }
  | { t: 'elem' }
  | { t: 'dyn' }
  | { t: 'dynkey' };

export function formatPath(segs: readonly Seg[]): string {
  let out = '';
  for (const s of segs) {
    if (s.t === 'elem') out += '[]';
    else if (s.t === 'dyn') out += '{}';
    else if (s.t === 'dynkey') out += (out ? '.' : '') + '$key';
    else out = appendKey(out, s.k);
  }
  return out;
}

export function appendKey(base: string, key: string): string {
  if (key === '' || key === '$key' || /[.[\]{}"']/.test(key)) return `${base}[${JSON.stringify(key)}]`;
  return base ? `${base}.${key}` : key;
}

export function parsePath(path: string): Seg[] {
  const segs: Seg[] = [];
  const quoted = /\[("(?:[^"\\]|\\.)*")\]/y;
  const bare = /[^.[\]{}"']+/y;
  let i = 0;
  while (i < path.length) {
    if (path.startsWith('[]', i)) { segs.push({ t: 'elem' }); i += 2; continue; }
    if (path.startsWith('{}', i)) { segs.push({ t: 'dyn' }); i += 2; continue; }
    quoted.lastIndex = i;
    const q = quoted.exec(path);
    if (q) { segs.push({ t: 'key', k: JSON.parse(q[1]!) as string }); i = quoted.lastIndex; continue; }
    if (path[i] === '.' && i > 0) i++;
    else if (i > 0) throw new TextError(`路徑格式錯誤：${path}`, `Invalid path: ${path}`);
    bare.lastIndex = i;
    const b = bare.exec(path);
    if (!b) throw new TextError(`路徑格式錯誤：${path}`, `Invalid path: ${path}`);
    segs.push(b[0] === '$key' ? { t: 'dynkey' } : { t: 'key', k: b[0] });
    i = bare.lastIndex;
  }
  return segs;
}

export function sameSeg(a: Seg, b: Seg): boolean {
  return a.t === b.t && (a.t !== 'key' || a.k === (b as { k: string }).k);
}

export function isPrefix(prefix: readonly Seg[], segs: readonly Seg[]): boolean {
  return prefix.length <= segs.length && prefix.every((s, i) => sameSeg(s, segs[i]!));
}

export function joinPath(record: string, rel: string): string {
  return formatPath([...parsePath(record), ...parsePath(rel)]);
}
