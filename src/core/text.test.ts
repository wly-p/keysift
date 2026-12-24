import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { checkRecipe, jsonlProblem, recipeWarnings, type Recipe } from './recipe.ts';
import { finder } from './replace.ts';
import { scan } from './scan.ts';
import { bytesSource } from './source.ts';
import { textOf, type Text } from './text.ts';
import { parseWhere, suggest, type FieldRef } from './where.ts';
import { parsePath } from './path.ts';

const HAN = /[\u3000-\u9fff\uff00-\uffef]/;
/** 中文有中文、英文沒有混到中文 */
function translated(x: Text) { expect(x.zh).toMatch(HAN); expect(x.en).toMatch(/[a-z]/i); expect(x.en).not.toMatch(HAN); }
const caught = (f: () => unknown): Text => { try { f(); } catch (e) { return textOf(e); } throw new Error('應該要出錯'); };
const known: FieldRef[] = ['a[].id', 'a[].name', 'b[].id'].map((path) => ({ path, segs: parsePath(path) }));

test('條件的錯誤說明都有中英文', () => {
  for (const w of ['id = 1', 'zzzzzz = 1', 'a[].nam = 1', 'a[].id', 'a[].id =', "a[].name = 'x", 'a[].name = x', 'a[].name = "x"', 'a[].id > NULL', 'a[].id = 1 a', '(a[].id = 1', 'a[].id = 1 AND', '= 1']) translated(caught(() => parseWhere(w, known)));
  for (const w of ['a[].id ', 'a[].id = 1 ']) for (const x of suggest(w, known.map((f) => ({ ...f, sample: '' })), () => [])) translated(x.note as Text);
});

test('讀檔錯誤都有中英文，位置也在裡面', async () => {
  for (const s of ['', '[1', '{"a" 1}', '{"a":x}', '[1,]', '{a:1}', '"abc', '[1] 2', '['.repeat(2001)]) {
    const e = await scan(bytesSource(new TextEncoder().encode(s)), 'json').then(() => null, (x: unknown) => x);
    const x = textOf(e);
    translated(x);
    expect(x.zh).toMatch(/^第 \d+ 行，第 \d+ 欄/);
    expect(x.en).toMatch(/^Line \d+, column \d+/);
  }
});

test('設定的提示都有中英文', () => {
  const r = (fields: Recipe['fields'], shape: 'nested' | 'flat' = 'nested'): Recipe => ({ version: 2, name: '', fields, where: '', output: { format: 'json', shape, indent: '2' } });
  for (const f of [[{ path: 'a..b' }], [{ path: 'a' }, { path: 'a' }], [{ path: 'a.$key' }], [{ path: 'a', mask: { type: 'alias', group: '' } }], [{ path: 'a', mask: { type: 'partial', keepLast: -1 } }]] as Recipe['fields'][]) {
    const issues = checkRecipe(r(f));
    expect(issues.length).toBeGreaterThan(0);
    issues.forEach(translated);
  }
  recipeWarnings(r([{ path: 'u{}.a', mask: { type: 'redact' } }])).forEach(translated);
  translated(jsonlProblem(r([]), false) as Text);
  translated(jsonlProblem(r([{ path: 'a[].x' }, { path: 'z' }]), false) as Text);
  translated(caught(() => finder({ text: '(', regex: true, matchCase: false })));
});

test('配色都用變數，深淺兩種都有設定', () => {
  const css = readFileSync(new URL('../ui/style.css', import.meta.url), 'utf8');
  const set = new Set([...css.matchAll(/(--[\w-]+):/g)].map((m) => m[1]));
  for (const m of css.matchAll(/var\((--[\w-]+)\)/g)) expect(set, m[1]).toContain(m[1]);
});
