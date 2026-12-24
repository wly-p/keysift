import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Line, View } from '../core/view.ts';
import { indexAt, isScalar, pieces, rawPieces, readRaw, wrap, type Hit, type Piece, type Raw } from './find.ts';
import { narrow, t } from './settings.ts';
import { Virtual } from './Virtual.tsx';

interface Common {
  /** 被條件濾掉的行，換底色但不隱藏；2 是一段的第一行 */
  off: Uint8Array;
  picked: Set<string>;
  lit: Uint8Array;
  hits: Hit[];
  now: Hit | undefined;
  replacing: boolean;
  onPick(path: string): void;
  onFilter(line: Line): void;
}

const draw = (ps: Piece[]) => ps.map((p, i) => (p.kind ? <mark key={i} className={p.kind}>{p.text}</mark> : p.text));
/** 每一行的搜尋結果，key 與值分開 */
function useHits(hits: Hit[]) {
  return useMemo(() => {
    const out = new Map<string, Hit[]>();
    for (const h of hits) { const id = h.line + (h.isKey ? 'k' : 'v'); const list = out.get(id); if (list) list.push(h); else out.set(id, [h]); }
    return out;
  }, [hits]);
}
/** 空字串的 key 沒有字可以點；陣列元素沒有 key。物件與陣列的 key 是選整包 */
const canPick = (l: Line) => l.pick !== null && l.key !== '';
const canFilter = (l: Line) => l.key !== null && l.key !== '' && !l.cut && l.path !== null && isScalar(l);

export function TidyView({ view, off, picked, lit, hits, now, replacing, onPick, onFilter }: Common & { view: View }) {
  const { lines } = view;
  // 手機上每行高一點，才不容易點錯
  const [row, edge, step] = narrow.matches ? [40, 16, 16] : [29, 24, 20];
  const byLine = useHits(hits);
  return (
    <Virtual className="json" label={t('JSON 內容', 'JSON content')} row={row} count={lines.length} target={now ? now.line : -1} token={now} render={(n) => {
      const l = lines[n]!, gone = off[n] !== 0;
      const on = l.pick !== null && picked.has(l.pick);
      const key = l.key === null ? null : draw(pieces(l.key, byLine.get(n + 'k'), now, false, false));
      const quote = l.type === 'string' ? '"' : '';
      const value = isScalar(l) ? <>{quote}{draw(pieces(l.text, byLine.get(n + 'v'), now, replacing, l.type === 'string'))}{l.cut && '…'}{quote}</> : l.text;
      return (
        <div key={n} className={gone ? 'line gone' : lit[n] ? 'line on' : 'line'} style={{ paddingLeft: edge + l.depth * step }}>
          {key !== null && (canPick(l)
            ? <button className="key" aria-pressed={on} title={l.pick!} onClick={() => onPick(l.pick!)}>{key}</button>
            : <span className="soft">{l.key === '' ? '""' : key}</span>)}
          {key !== null && ': '}
          {!gone && canFilter(l) ? <button className="value" title={t('只看這個值', 'Show only this value')} onClick={() => onFilter(l)}>{value}</button> : value}
          {l.comma && ','}
          {off[n] === 2 && <span className="unmet">{t('不符合', 'No match')}</span>}
        </div>
      );
    }}>{view.truncated && <p className="foot">{t(`內容很大，這裡只顯示前 ${lines.length.toLocaleString()} 行；搜尋也只到這裡。條件、複製與匯出會處理整份。`, `Large file: only the first ${lines.length.toLocaleString()} lines are shown and searched. Conditions, copy and export cover the whole file.`)}</p>}</Virtual>
  );
}

export function RawView({ view, blob, off, picked, lit, hits, now, replacing, onPick, onFilter }: Common & { view: View; blob: Blob }) {
  const [raw, setRaw] = useState<Raw | null>(null);
  const [columns, setColumns] = useState(0);
  const byLine = useHits(hits);
  useEffect(() => {
    let live = true;
    void readRaw(blob, view).then((r) => { if (live) setRaw(r); }, () => {});
    return () => { live = false; };
  }, [blob, view]);
  const starts = useMemo(() => (raw && columns ? wrap(raw.text, columns) : []), [raw, columns]);
  const target = useMemo(() => {
    if (!raw || !now) return -1;
    const atom = raw.atoms.find((x) => x.line === now.line && x.isKey === now.isKey);
    return atom ? indexAt(starts, Math.min(atom.a + 1 + now.from, atom.b), (x) => x) : -1;
  }, [raw, starts, now]);

  const row = (i: number): ReactNode => {
    const { text, atoms, marks } = raw!;
    const from = starts[i]!, to = starts[i + 1] ?? text.length;
    const out: ReactNode[] = [];
    const tone = (n: number) => (off[n] ? 'dimmed' : lit[n] ? 'lit' : 'soft');
    // 一般文字：同一段裡，濾掉的、選到的與其他的分開畫
    const plain = (a: number, b: number) => {
      let m = indexAt(marks, a, (x) => x.at);
      while (a < b) {
        const kind = m >= 0 ? tone(marks[m]!.line) : 'soft';
        while (m + 1 < marks.length && marks[m + 1]!.at < b && tone(marks[m + 1]!.line) === kind) m++;
        const next = m + 1 < marks.length ? Math.min(b, marks[m + 1]!.at) : b;
        out.push(<span key={a} className={kind}>{text.slice(a, next)}</span>);
        a = next;
        m++;
      }
    };
    let at = from;
    let k = Math.max(0, indexAt(atoms, from, (x) => x.a));
    // 每行開頭的縮排不上底色；從上一行接過來的長字串除外
    if (!(atoms[k] && atoms[k]!.a < from && atoms[k]!.b > from)) {
      while (at < to && ' \t'.includes(text[at]!)) at++;
      if (at > from) out.push(text.slice(from, at));
    }
    for (; k < atoms.length && atoms[k]!.a < to; k++) {
      const x = atoms[k]!;
      if (x.b <= from) continue;
      const a = Math.max(x.a, from), b = Math.min(x.b, to), l = view.lines[x.line]!;
      if (a > at) plain(at, a);
      at = b;
      const gone = off[x.line] !== 0;
      const body = draw(rawPieces(text.slice(x.a, x.b), byLine.get(x.line + (x.isKey ? 'k' : 'v')), now, replacing && !x.isKey, a - x.a, b - x.a));
      if (x.isKey && canPick(l)) out.push(<button key={a} className={gone ? 'key gone' : 'key'} aria-pressed={picked.has(l.pick!)} title={l.pick!} onClick={() => onPick(l.pick!)}>{body}</button>);
      else if (gone) out.push(<span key={a} className="dimmed">{body}</span>);
      else if (!x.isKey && canFilter(l)) out.push(<button key={a} className={lit[x.line] ? 'value lit' : 'value'} title={t('只看這個值', 'Show only this value')} onClick={() => onFilter(l)}>{body}</button>);
      else out.push(<span key={a} className={lit[x.line] ? 'lit' : ''}>{body}</span>);
    }
    if (at < to) plain(at, to);
    return <div key={i} className="rawline">{out}</div>;
  };
  return (
    <Virtual className="json raw" label={t('JSON 原文', 'Original JSON')} row={27} count={raw ? starts.length : 0} target={target} token={now} onColumns={setColumns} render={row}>
      {raw?.cut && <p className="foot">{t('後面還有內容沒有顯示，複製結果不受影響。', 'There is more content below that isn’t shown. Copying is not affected.')}</p>}
    </Virtual>
  );
}
