import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Masker, type Mask } from '../core/mask.ts';
import { flatNames, lastName, planOf, type Plan } from '../core/names.ts';
import { parsePath } from '../core/path.ts';
import type { Preview } from '../core/preview.ts';
import type { FieldRule, Recipe } from '../core/recipe.ts';
import { both } from '../core/text.ts';
import { Num } from '../core/value.ts';
import type { PathRow } from '../worker/protocol.ts';
import { narrow, say, t } from './settings.ts';
import { Two } from './Two.tsx';
import { isLeaf } from './Where.tsx';
import { Virtual } from './Virtual.tsx';

const NAMES = { none: both('原本的值', 'Original value'), alias: both('換成代號', 'Replace with an alias'), partial: both('只留最後幾碼', 'Keep only the end'), redact: both('全部遮住', 'Hide completely') };
const TAGS = { alias: both('換成代號', 'alias'), redact: both('全部遮住', 'hidden') };
const tagOf = (m?: Mask) => {
  if (!m) return both('', '');
  const x = m.type === 'partial' ? both(`只留後 ${m.keepLast} 碼`, `last ${m.keepLast} kept`) : TAGS[m.type];
  return both(`・${x.zh}`, ` · ${x.en}`);
};
const clip = (s: string) => (s.length > 18 ? s.slice(0, 18) + '…' : s);

/** 點選單以外的地方或按 Esc 就關閉 */
export function useAway(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest?.('[data-pop]')) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) close(); };
    window.addEventListener('mousedown', down);
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('mousedown', down); window.removeEventListener('keydown', key); };
  });
}

interface MenuProps {
  rule: FieldRule; row: PathRow | undefined; nested: boolean; name: string; right?: boolean;
  onChange(patch: Partial<FieldRule>): void; onRemove(): void; onClose(): void;
}
function Menu({ rule, row, nested, name, right, onChange, onRemove, onClose }: MenuProps) {
  const box = useRef<HTMLDivElement>(null);
  const [text, setText] = useState((nested ? rule.key : rule.column) ?? name);
  // 選單開在下方時，把結果捲到整個選單都看得見
  useEffect(() => {
    let el = box.current!.parentElement;
    while (el && !/auto|scroll/.test(getComputedStyle(el).overflowY)) el = el.parentElement;
    if (el) el.scrollTop += Math.max(0, box.current!.getBoundingClientRect().bottom + 12 - el.getBoundingClientRect().bottom);
  }, [rule.mask?.type]);
  const first = row?.values[0];
  const value = !first ? null : first.type === 'number' ? new Num(first.text) : first.text;
  const options: [keyof typeof NAMES, Mask | undefined][] = [
    ['none', undefined],
    ['alias', rule.mask?.type === 'alias' ? rule.mask : { type: 'alias', group: name }],
    ['partial', rule.mask?.type === 'partial' ? rule.mask : { type: 'partial', keepLast: 3 }],
    ['redact', { type: 'redact' }],
  ];
  const sample = (m?: Mask) => { if (value === null) return ''; const v = m ? new Masker().apply(value, m) : value; return clip(v instanceof Num ? v.text : String(v)); };
  return (
    <div ref={box} data-pop="menu" className={`pop menu${right ? ' right' : ''}`}>
      <button className="plain x" aria-label={t('關閉選單', 'Close menu')} onClick={onClose}>✕</button>
      <label>{t('輸出名稱', 'Output name')}
        <input
          aria-label={t(`${rule.path} 的輸出名稱`, `Output name for ${rule.path}`)} value={text} placeholder={name} autoComplete="off" spellCheck={false}
          onChange={(e) => { setText(e.target.value); onChange({ [nested ? 'key' : 'column']: e.target.value || undefined }); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) onClose(); }}
        />
      </label>
      {(!row || (isLeaf(row) && !row.types.object && !row.types.array) || rule.mask) && options.map(([k, m]) => {
        const on = (rule.mask?.type ?? 'none') === k;
        return (
          <div key={k}>
            <button className="item" aria-pressed={on} onClick={() => { onChange({ mask: m }); if (k === 'none' || k === 'redact') onClose(); }}>
              <i>{on ? '✓' : ''}</i><span>{say(NAMES[k])}</span><code>{sample(m)}</code>
            </button>
            {on && rule.mask?.type === 'alias' && (
              <label className="inline" title={t('開頭相同的 key 會共用代號，例如買家與賣家的 email', 'Keys with the same prefix share aliases, e.g. buyer and seller email')}>{t('代號開頭', 'Alias prefix')}
                <input aria-label={t('代號開頭', 'Alias prefix')} value={rule.mask.group} onChange={(e) => onChange({ mask: { type: 'alias', group: e.target.value } })} />
              </label>
            )}
            {on && rule.mask?.type === 'partial' && (
              <label className="inline">{t('保留幾碼', 'Characters to keep')}
                <input aria-label={t('保留幾碼', 'Characters to keep')} type="number" min={0} max={99} value={rule.mask.keepLast} onChange={(e) => onChange({ mask: { type: 'partial', keepLast: Math.max(0, Math.min(99, Math.trunc(Number(e.target.value)) || 0)) } })} />
              </label>
            )}
          </div>
        );
      })}
      <hr />
      <button className="item danger" onClick={onRemove}><i /><span>{t('移除', 'Remove')}</span></button>
    </div>
  );
}

export interface Shot { preview: Preview; recipe: Recipe; plan: Plan }
interface Props {
  shot: Shot; fields: FieldRule[]; rows: PathRow[]; unit: string | null;
  /** 預覽裡的路徑對應到要選的路徑 */
  canon(path: string): string;
  onChange(path: string, patch: Partial<FieldRule>): void; onRemove(path: string): void;
}

/** 結果就是要複製的內容；點 key 可以改名、脫敏 */
export function Result({ shot, fields, rows, unit, canon, onChange, onRemove }: Props) {
  const { preview, recipe, plan } = shot;
  const [open, setOpen] = useState<{ path: string; at: number } | null>(null);
  const close = () => setOpen(null);
  useAway(open !== null, close);
  const nested = plan.group === null;
  const names = useMemo(() => new Map(plan.group ? flatNames(plan.group).map((n, i) => [plan.group!.picks[i]!.rule.path, n]) : []), [plan]);
  const flatName = (rule: FieldRule) => flatNames(planOf({ ...recipe, output: { ...recipe.output, format: 'csv', list: undefined }, fields: [rule] }, []).group!)[0]!;
  const firstAt = useMemo(() => {
    const out = new Map<string, number>();
    preview.lines.forEach((l, i) => { if (l.path !== null && !out.has(l.path)) out.set(l.path, i); });
    return out;
  }, [preview]);
  const menu = (path: string, right?: boolean): ReactNode => {
    // 整包裡的 key 還沒有自己的設定，改了才拆出來
    const rule = fields.find((f) => f.path === path) ?? { path };
    // 代號開頭用攤平的名稱，才看得出是哪一個 key
    const name = nested ? lastName(parsePath(path)) : names.get(path) ?? '';
    return (
      <Menu
        rule={rule} row={rows.find((r) => r.path === path)} nested={nested} name={name} right={right} onClose={close}
        onChange={(p) => onChange(path, p.mask?.type === 'alias' && rule.mask?.type !== 'alias' ? { mask: { type: 'alias', group: flatName(rule) || name } } : p)}
        onRemove={() => { close(); onRemove(path); }}
      />
    );
  };
  const toggle = (path: string, at: number) => setOpen(open?.path === path && open.at === at ? null : { path, at });

  if (plan.csv) {
    if (!plan.group) return <p className="hint">{narrow.matches ? t('到「原始資料」點 key，結果會出現在這裡。', 'Pick keys in Source and the result appears here.') : t('點左邊亮色的 key，結果會馬上出現在這裡。', 'Click a highlighted key on the left and the result appears here.')}</p>;
    const picks = plan.group.picks;
    return (
      <div className="table" tabIndex={0} role="region" aria-label={t('結果表格', 'Result table')}>
        <table>
          <thead><tr>{picks.map(({ rule: { path } }, i) => (
            <th key={path} scope="col" className={open?.path === path ? 'open' : ''}>
              <button data-pop="key" aria-expanded={open?.path === path} aria-label={t(`設定 ${path}`, `Options for ${path}`)} onClick={() => toggle(path, 0)}>
                <code>{path || t('（整筆）', '(whole record)')}</code> ▾
                <small><Two zh="輸出成" en="Output as" /> {names.get(path)}<em><Two {...tagOf(fields.find((f) => f.path === path)?.mask)} /></em></small>
              </button>
              {open?.path === path && menu(path, i > 0 && i >= picks.length / 2)}
            </th>
          ))}</tr></thead>
          <tbody>{preview.cells.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} title={c ?? 'null'}>{c === null ? <span className="faint">null</span> : c}</td>)}</tr>)}</tbody>
        </table>
        {!preview.cells.length && <p className="hint">{t('沒有符合的資料', 'No matching data')}</p>}
        {preview.more && <p className="foot">{t(`只顯示前 ${preview.cells.length} 筆，複製會包含全部。`, `Only the first ${preview.cells.length} records are shown. Copying includes all of them.`)}</p>}
      </div>
    );
  }
  const { lines } = preview;
  if (unit === null) {
    let text = '';
    for (const l of lines) { text += (l.key === null ? '' : JSON.stringify(l.key) + ':') + l.text + (l.comma ? ',' : ''); if (text.length > 20_000) break; }
    return <pre className="min" tabIndex={0}>{text}{(preview.more || text.length > 20_000) && <span className="foot">{t('…後面還有，複製會包含全部', '…there is more. Copying includes everything')}</span>}</pre>;
  }
  return (
    <Virtual className="out" label={t('結果 JSON', 'Result JSON')} row={26} count={lines.length} render={(i) => {
      const l = lines[i]!;
      const kind = l.text[0] === '"' ? 't-str' : /^[[\]{}]/.test(l.text) ? 't-punc' : 't-num';
      const path = l.path === null ? null : canon(l.path);
      const rule = path === null ? undefined : fields.find((f) => f.path === path || f.path === l.path) ?? { path };
      const isOpen = !!rule && open?.path === rule.path && open.at === i;
      const text = <span className={kind}>{l.text}</span>;
      return (
        <div key={i} className={isOpen ? 'line open' : 'line'}>
          <span>{unit.repeat(l.depth)}</span>
          {rule
            ? <button data-pop="key" className="k" aria-expanded={isOpen} aria-label={t(`設定 ${rule.path}`, `Options for ${rule.path}`)} onClick={() => toggle(rule.path, i)}>{l.key === null ? text : JSON.stringify(l.key)}</button>
            : l.key !== null && JSON.stringify(l.key)}
          {l.key !== null && ': '}{!(rule && l.key === null) && text}{l.comma && ','}
          {rule && fields.includes(rule) && firstAt.get(rule.path) === i && <span className="from">{rule.path}{say(tagOf(rule.mask))}</span>}
          {isOpen && menu(rule!.path)}
        </div>
      );
    }}>{preview.more && <p className="foot">{t(`只顯示前 ${lines.length.toLocaleString()} 行，複製會包含全部。`, `Only the first ${lines.length.toLocaleString()} lines are shown. Copying includes everything.`)}</p>}</Virtual>
  );
}
