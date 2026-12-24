import { useState } from 'react';
import type { PathRow } from '../worker/protocol.ts';
import { both, type Text } from '../core/text.ts';
import { narrow, say, t } from './settings.ts';
import { lex, literal, suggest, wherePath } from '../core/where.ts';

const SEEN = both('出現過的值', 'seen in the data');
const NUMERIC = /^(number|boolean)$/;
export const isLeaf = (r: PathRow) => Object.keys(r.types).some((t) => t !== 'object' && t !== 'array');

/** 類 SQL 的查詢列：語法上色、打字提示、錯誤說明 */
export function Where({ query, problem, rows, onChange }: { query: string; problem: Text | null; rows: PathRow[]; onChange(q: string): void }) {
  const [focus, setFocus] = useState(false);
  const [at, setAt] = useState(0);
  const leaves = rows.filter(isLeaf).map((r) => ({ path: r.path, segs: r.segs, sample: r.values[0]?.text ?? '' }));
  const tips = focus ? suggest(query, leaves, (path) => (rows.find((r) => r.path === path)?.values ?? []).map((v) => ({ put: literal(v.type, v.text), note: SEEN }))) : [];
  // 還在打字時先不說錯
  const early = focus && (tips.length > 0 || /還沒打完|少了|後面要接/.test(problem?.zh ?? ''));
  const failed = !!problem && !early;
  const eg = rows.find((r) => isLeaf(r) && r.values.length && r.segs.some((s) => s.t === 'elem')) ?? rows.find((r) => isLeaf(r) && r.values.length);
  const example = eg && !narrow.matches ? `${t('，例如 ', ', e.g. ')}${wherePath(eg.segs)} = ${NUMERIC.test(eg.values[0]!.type) ? eg.values[0]!.text : literal('string', eg.values[0]!.text.slice(0, 12))}` : '';
  const put = (q: string) => { setAt(0); onChange(q); };
  const now = Math.min(at, tips.length - 1);
  return (
    <>
      <div className={`where${failed ? ' failed' : focus ? ' focus' : ''}`}>
        <label htmlFor="query">WHERE</label>
        <div className="editor">
          <div aria-hidden="true">{lex(query).map((x, i) => <span key={i} className={`t-${x.k}`}>{x.t}</span>)}{'\u200b'}</div>
          <textarea
            id="query" aria-label={t('過濾條件', 'Filter condition')} value={query} spellCheck={false} autoCapitalize="off" placeholder={`${t('過濾資料', 'Filter the data')}${example}`} rows={1}
            onChange={(e) => { setFocus(true); put(e.target.value.replaceAll('\n', ' ')); }}
            onFocus={() => setFocus(true)} onBlur={() => setFocus(false)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') setFocus(false);
              else if (!tips.length) { if (e.key === 'Enter') e.preventDefault(); }
              else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setAt((now + (e.key === 'ArrowDown' ? 1 : tips.length - 1)) % tips.length); }
              else if ((e.key === 'Tab' && !e.shiftKey) || e.key === 'Enter') { e.preventDefault(); put(tips[now]!.next); }
            }}
          />
        </div>
        {query && <button className="plain x" aria-label={t('清除條件', 'Clear the condition')} title={t('清除條件', 'Clear the condition')} onClick={() => put('')}>✕</button>}
        {tips.length > 0 && (
          <div className="pop tips">
            {tips.map((x, i) => (
              <button key={x.put} tabIndex={-1} className={i === now ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); put(x.next); }}><code>{x.put}</code><span>{say(x.note)}</span></button>
            ))}
            <p>{t('↑↓ 選擇，Tab 補上', '↑↓ to choose, Tab to insert')}</p>
          </div>
        )}
      </div>
      {failed && <p className="note error" role="alert">{say(problem)}</p>}
    </>
  );
}
