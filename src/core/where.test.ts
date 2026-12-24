import { expect, test } from 'vitest';
import { previewOf } from './preview.ts';
import type { Output, Recipe } from './recipe.ts';
import { applyPatches, planReplace, rawSpots, type Find } from './replace.ts';
import { scan } from './scan.ts';
import { bytesSource } from './source.ts';
import type { Format } from './tokenizer.ts';
import { buildView } from './view.ts';
import { andWhere, literal, parseWhere, suggest, wherePath, type FieldRef } from './where.ts';
import { exportTo } from './writers.ts';

const src = (s: string, chunk = 7) => bytesSource(new TextEncoder().encode(s), chunk);
const make = (fields: Recipe['fields'], where: string, output: Partial<Output> = {}): Recipe =>
  ({ version: 2, name: '', fields, where, output: { format: 'jsonl', shape: 'flat', indent: 'min', bom: false, ...output } });
const p = (...paths: string[]) => paths.map((path) => ({ path }));
async function run(input: string, r: Recipe, format: Format = 'json') {
  let text = '';
  const known: FieldRef[] = (await scan(src(input), format)).rows;
  const res = await exportTo(src(input), format, r, (b) => { text += new TextDecoder().decode(b); }, { known });
  return { text, res };
}

const DATA = '[{"i":1,"s":"Apple","n":12345678901234567890,"t":[{"p":5},{"p":150}]},{"i":2,"s":"","n":12345678901234567891,"t":[]},{"i":3,"s":null,"n":1.10,"d":"2026-01-05"},{"i":4,"s":"10","b":true,"d":"2026-02-01"}]';
const ids = async (where: string) => (await run(DATA, make(p('[].i'), where))).text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).i);

test('各種條件', async () => {
  expect(await ids("[].s = 'Apple'")).toEqual([1]);
  expect(await ids("[].s = 'apple'")).toEqual([]);
  expect(await ids("[].s LIKE '%APP%'")).toEqual([1]);
  expect(await ids("[].s != 'Apple'")).toEqual([2, 3, 4]);
  expect(await ids('[].s IS NOT NULL')).toEqual([1, 4]);
  expect(await ids('[].s IS NULL')).toEqual([2, 3]);
  expect(await ids('[].b = true')).toEqual([4]);
  expect(await ids('[].n = 12345678901234567891')).toEqual([2]);
  expect(await ids('[].n > 12345678901234567890')).toEqual([2]);
  expect(await ids('[].n = 1.1')).toEqual([3]);
  expect(await ids("[].n < 'abc'")).toEqual([]);
  expect(await ids('[].t[].p > 100')).toEqual([1]);
  expect(await ids('[].t[].p != 5')).toEqual([2, 3, 4]);
  expect(await ids("[].d >= '2026-01-31'")).toEqual([4]);
  expect(await ids("[].i IN (1, 3) AND NOT [].s = 'Apple' or [].i=4")).toEqual([3, 4]);
  expect(await ids("([].i = 1 OR [].i = 2) AND [].s NOT LIKE 'a%'")).toEqual([2]);
});

test('條件寫錯時說明原因', async () => {
  const known = (await scan(src('{"data":{"orders":[{"id":1,"user":{"id":2,"name":"x"}}]}}'), 'json')).rows;
  const why = (w: string) => { try { parseWhere(w, known); return ''; } catch (e) { return (e as Error).message; } };
  expect(why('data.orders[].id = 1')).toBe('');
  expect(why('data.orders.id = 1')).toBe('');
  expect(why('name = 1')).toContain('請寫完整路徑');
  expect(why('x.id = 1')).toContain('data.orders[].id、data.orders[].user.id');
  expect(why('nama = 1')).toContain('是不是 data.orders[].user.name');
  expect(why('data.orders[].id')).toContain('後面要接');
  expect(why('data.orders[].id =')).toContain('還沒打完');
  expect(why('data.orders[].id = abc')).toContain("'abc'");
  expect(why("data.orders[].id = 'a")).toContain('引號');
  expect(why('data.orders[].id = 1 data.orders[].id = 2')).toContain('少了 AND');
  expect(why('(data.orders[].id = 1')).toContain('少了 )');
});

test('特殊 key 與值都能寫進條件', () => {
  for (const k of ['a b', 'and', '12', "it's", 'x=1', 'a,b', '中文', '(x)', '']) {
    const segs = [{ t: 'key', k }, { t: 'elem' }, { t: 'key', k }] as const;
    const w = parseWhere(`${wherePath(segs)} = ${literal('string', "o'k")}`, null);
    expect(w.fields[0]!.segs).toEqual(segs);
    expect(w.test(() => "o'k")).toBe(true);
  }
  expect(andWhere('', 'a = 1')).toBe('a = 1');
  expect(andWhere('a = 1', 'a = 1')).toBe('a = 1');
  expect(andWhere('a = 1 OR b = 2', 'c = 3')).toBe('(a = 1 OR b = 2) AND c = 3');
  expect(andWhere("a = 'x or y'", 'c = 3')).toBe("a = 'x or y' AND c = 3");
});

test('打字提示', () => {
  const fields = [{ path: 'a[].id', segs: [{ t: 'key', k: 'a' }, { t: 'elem' }, { t: 'key', k: 'id' }], sample: '7' }] as (FieldRef & { sample: string })[];
  const tips = (t: string) => suggest(t, fields, () => [{ put: '7', note: '' }]).map((x) => x.next);
  expect(tips('i')).toEqual(['a[].id ']);
  expect(tips('a[].id ')[0]).toBe('a[].id = ');
  expect(tips('a[].id =')).toEqual(['a[].id = 7 ']);
  expect(tips('a[].id = 7 ')).toEqual(['a[].id = 7 AND ', 'a[].id = 7 OR ']);
});

// ---- 條件與輸出一起使用 ----
const SAMPLE = `{"id":"req-88","meta":{"id":"m-1","total":4},"data":{"orders":[
{"id":10023,"user":{"id":7,"name":"林雅婷"},"items":[{"id":1,"sku":"A1","price":110},{"id":2,"sku":"B2","price":20}],"paid":true},
{"id":10024,"user":{"id":9,"name":"陳志明"},"items":[{"id":1,"sku":"C3","price":560}],"paid":false},
{"id":10025,"user":{"id":7,"name":"林雅婷"},"items":[],"paid":true},
{"id":10026,"user":{"id":12,"name":"王小美"},"items":[{"id":1,"sku":"A1","price":110}],"paid":true}],
"customers":[{"id":7,"name":"林雅婷"},{"id":9,"name":"陳志明"}]}}`;
const O = 'data.orders[]', PAID = `${O}.paid = true`;
const SIX = p(`${O}.id`, `${O}.user.id`, `${O}.user.name`, `${O}.items[].id`, `${O}.items[].sku`, `${O}.items[].price`);
const json = { format: 'json', shape: 'nested' } as const;
const out = async (fields: Recipe['fields'], where: string, output: Partial<Output>, input = SAMPLE) => (await run(input, make(fields, where, output))).text.trimEnd().replaceAll('\r', '');

test('保留層級：整份只留選到的 key，清單依條件過濾', async () => {
  expect(await out(SIX, PAID, json)).toBe('{"data":{"orders":[{"id":10023,"user":{"id":7,"name":"林雅婷"},"items":[{"id":1,"sku":"A1","price":110},{"id":2,"sku":"B2","price":20}]},{"id":10025,"user":{"id":7,"name":"林雅婷"},"items":[]},{"id":10026,"user":{"id":12,"name":"王小美"},"items":[{"id":1,"sku":"A1","price":110}]}]}}');
  expect(await out(p(`${O}.id`, 'data.customers[].id', 'id'), PAID, json)).toBe('{"id":"req-88","data":{"orders":[{"id":10023},{"id":10025},{"id":10026}],"customers":[{"id":7},{"id":9}]}}');
  expect(await out(p(`${O}.id`, 'data.customers[].id', 'id'), "meta.id = 'x'", json)).toBe('{"id":"req-88","data":{"orders":[],"customers":[]}}');
  // 條件跨兩份清單時無法一起比對，所以不過濾
  expect(await out(p(`${O}.id`), `${PAID} AND data.customers[].id = 7`, json)).toBe('{"data":{"orders":[{"id":10023},{"id":10024},{"id":10025},{"id":10026}]}}');
  expect(await out([], '', json)).toBe(JSON.stringify(JSON.parse(SAMPLE)));
  expect(await out([], "id = 'x'", json)).toBe('{}');
});

test('攤平與表格：名稱加前綴、下層帶上層欄位、清單外以 root 開頭', async () => {
  const csv = { format: 'csv' } as const;
  expect(await out([...SIX, ...p('id', 'meta.id')], PAID, csv)).toBe(`id,user_id,user_name,items_id,items_sku,items_price,root_id,root_meta_id
10023,7,林雅婷,"[1,2]","[""A1"",""B2""]","[110,20]",req-88,m-1
10025,7,林雅婷,[],[],[],req-88,m-1
10026,12,王小美,[1],"[""A1""]",[110],req-88,m-1`);
  expect(await out(SIX, PAID, { ...csv, level: `${O}.items[]` })).toBe('id,user_id,user_name,items_id,items_sku,items_price\n10023,7,林雅婷,1,A1,110\n10023,7,林雅婷,2,B2,20\n10026,12,王小美,1,A1,110');
  expect(await out(SIX, `${O}.items[].price > 100`, { ...csv, level: `${O}.items[]` })).toContain('10024,9,陳志明,1,C3,560');
  expect(await out(p('data.customers[].id', 'id'), '', { format: 'json' })).toBe('[{"id":7,"root_id":"req-88"},{"id":9,"root_id":"req-88"}]');
  expect(await out(p('data.orders[].id', 'data.customers[].id', 'id'), PAID, { ...csv, list: 'data.customers[]' })).toBe('id,root_id\n7,req-88\n9,req-88');
  expect(await out(p('root', 'list[].root', 'list[].user_id', 'list[].user.id'), '', csv, '{"root":1,"list":[{"root":2,"user_id":5,"user":{"id":6}}]}')).toBe('root_root,root,user_id,user_id_2\n1,2,5,6');
  expect(await out(p('id', 'x.id'), '', csv, '{"id":1,"x":{"id":2}}')).toBe('id,x_id\n1,2');
  // 清單後面才出現的最外層 key 也帶得到
  expect(await out(p('l[].a', 'z'), '', csv, '{"l":[{"a":1}],"z":9}')).toBe('a,root_z\n1,9');
  expect(await out(p('l[].a'), 'z = 9', csv, '{"l":[{"a":1}],"z":9}')).toBe('a\n1');
});

test('縮排', async () => {
  const input = '{"a":[{"b":1.10,"c":[]},{"b":null}],"d":{}}';
  expect(await out([], '', { ...json, indent: '2' }, input)).toBe('{\n  "a": [\n    {\n      "b": 1.10,\n      "c": []\n    },\n    {\n      "b": null\n    }\n  ],\n  "d": {}\n}');
  expect(await out(p('a[].b'), '', { format: 'json', indent: 'tab' }, input)).toBe('[\n\t{\n\t\t"b": 1.10\n\t},\n\t{\n\t\t"b": null\n\t}\n]');
});

test('過濾欄位不會跟著輸出，假名只編留下來的資料', async () => {
  const input = '[{"u":{"e":"a","x":1},"k":"no"},{"u":{"e":"b","x":2},"k":"yes"},{"u":"secret","k":"yes"}]';
  const f: Recipe['fields'] = [{ path: '[].u.e', mask: { type: 'alias', group: 'p' } }], w = "[].k = 'yes' AND [].u IS NOT NULL";
  expect((await run(input, make(f, w))).text).toBe('{"u_e":"p_001"}\n{}\n');
  expect((await run(input, make(f, w, { shape: 'nested' }))).text).toBe('{"u":{"e":"p_001"}}\n{}\n');
  let text = '';
  await exportTo(src('{"u":{"a":{"n":1},"b":{"n":2}}}'), 'json', make(p('u{}.n'), "u{}.$key = 'b'"), (b) => { text += new TextDecoder().decode(b); });
  expect(text).toBe('{"n":2}\n');
});

async function preview(input: string, r: Recipe, format: Format = 'json') {
  const known = (await scan(src(input), format)).rows, view = await buildView(src(input), format, new Set());
  return previewOf(src(input), format, r, view, { known, readAll: true });
}
test('預覽和匯出的內容相同，並回報左邊要藏起來的資料', async () => {
  const r = make([{ path: `${O}.id`, mask: { type: 'alias', group: 'n' } }, ...p(`${O}.items[].sku`, 'id')], PAID, { ...json, indent: '2' });
  const v = await preview(SAMPLE, r);
  const text = v.lines.map((l) => '  '.repeat(l.depth) + (l.key === null ? '' : `${JSON.stringify(l.key)}: `) + l.text + (l.comma ? ',' : '')).join('\n');
  expect(text + '\n').toBe((await run(SAMPLE, r)).text);
  expect(v.lines.find((l) => l.key === 'sku')!.path).toBe(`${O}.items[].sku`);
  expect(v.hidden).toEqual({ [O]: [1] });
  expect(v.counts.find((c) => c.base === O)).toEqual({ base: O, seen: 4, kept: 3 });
  const j = await preview('{"a":1}\n{bad\n{"a":2}\n{"a":2}', make([], '[].a = 2', json), 'jsonl');
  expect([j.hidden, j.counts[0]]).toEqual([{ '[]': [0] }, { base: '[]', seen: 3, kept: 2 }]);
});

async function swap(input: string, find: string, put: string, o: Partial<Find> & { where?: string; only?: { at: number; nth: number }; format?: Format } = {}, chunk = 7) {
  const s = src(input, chunk), format = o.format ?? 'json', known = (await scan(s, format)).rows;
  const { patches, count } = await planReplace(s, format, { find: { text: find, regex: false, matchCase: false, ...o }, put, where: o.where ?? '', only: o.only }, { known });
  const parts: Uint8Array[] = [];
  for await (const b of applyPatches(s, patches)) parts.push(b.slice());
  return [Buffer.concat(parts).toString(), count];
}
test.each([1, 3, 999])('取代只動到值，其他原文不變（每段 %i）', async (chunk) => {
  const t = (...a: Parameters<typeof swap>) => swap(a[0], a[1], a[2], a[3], chunk);
  expect(await t('{ "ab" : "Ab ab",\n"n":1.10 , "b":true}', 'ab', 'x')).toEqual(['{ "ab" : "x x",\n"n":1.10 , "b":true}', 2]);
  expect(await t('[1.10,true,null,"q\\"\\\\",12]', '1', '2')).toEqual(['[2.20,true,null,"q\\"\\\\",22]', 3]);
  expect(await t('[110,true]', '110', 'a"b')).toEqual(['["a\\"b",true]', 1]);
  expect(await t('["\\u4e2d文\\"x"]', '文', '國')).toEqual(['["中國\\"x"]', 1]);
  expect(await t('["user-7"]', '(\\w+)-(\\d)', '$2:$1:$&', { regex: true })).toEqual(['["7:user:user-7"]', 1]);
  expect(await t('["aba"]', 'a', 'Z', { only: { at: 1, nth: 1 } })).toEqual(['["abZ"]', 1]);
  expect(await t('["Aa"]', 'a', '', { matchCase: true })).toEqual(['["A"]', 1]);
  expect(await t('{"k":"a","l":[{"v":"a","ok":false},{"v":"a","ok":true}]}', 'a', 'b', { where: 'l[].ok = true' })).toEqual(['{"k":"b","l":[{"v":"a","ok":fblse},{"v":"b","ok":true}]}'.replace('fblse', 'false'), 2]);
  expect(await t('{"a":"x"}\n{"a":"x",}\n"x"', 'x', 'y', { format: 'jsonl' })).toEqual(['{"a":"y"}\n{"a":"x",}\n"y"', 2]);
});
test('正規表示式寫錯、逸出字元的位置', async () => {
  await expect(swap('[1]', '(', '', { regex: true })).rejects.toThrow('正規');
  expect(rawSpots('"a\\n\\u4e2d中"')).toEqual([1, 2, 4, 10, 11]);
  expect(rawSpots('12')).toEqual([0, 1, 2]);
});

test('JSON 檢視：路徑、點選目標與排版', async () => {
  const show = async (s: string, f: Format, dyn: string[] = []) => (await buildView(src(s), f, new Set(dyn))).lines
    .map((l) => `${' '.repeat(l.depth)}${l.key === null ? '' : l.key + ':'}${l.text}${l.comma ? ',' : ''}|${l.pick ?? ''}`);
  expect(await show('{"a":[{"b":1.10,"t":["x","y"]}],"e":[],"o":{}}', 'json')).toEqual([
    '{|', ' a:[|a', '  {|', '   b:1.10,|a[].b', '   t:[|a[].t[]', '    x,|', '    y|', '   ]|', '  }|', ' ],|', ' e:[],|e', ' o:{}|o', '}|',
  ]);
  expect(await show('{"a":1}\n{"a":[\n{"a":2}', 'jsonl')).toEqual(['{|', ' a:1|[].a', '}|', '{|', ' a:2|[].a', '}|']);
  expect((await show('{"u":{"amy":{"n":1}}}', 'json', ['u']))[2]).toBe('  amy:{|u{}.$key');
});
test('JSON 檢視：每一行屬於清單的第幾個、在原文的哪裡', async () => {
  const text = '{"x":"中","l":[{"a":[1]},2]}';
  const v = await buildView(src(text), 'json', new Set());
  expect(v.lines.map((l) => (l.list ? `${l.list}${l.nth}` : ''))).toEqual(['', '', '', 'l[]0', 'l[]0', 'l[]0', 'l[]0', 'l[]0', 'l[]1', '', '']);
  const bytes = Buffer.from(text), at = (n: number) => bytes.subarray(n).toString()[0];
  expect([at(v.lines[1]!.keyAt), at(v.lines[1]!.at), at(v.lines[8]!.at), v.items]).toEqual(['"', '"', '2', { 'l[]': 2 }]);
  expect((await buildView(src('{"a":1}\n{"a":[\n{"a":2}'), 'jsonl', new Set())).items).toEqual({ '[]': 2 });
});

test('LIKE 的 * 與 % 都代表任意文字', async () => {
  const data = JSON.stringify([['0912345678'], ['0922111333'], ['x0912'], ['***678'], ['50%'], ['a_b'], ['A.B\nc'], ['C:\\dir'], ['', null], [912345], ['aba']].map(([v], i) => ({ i, v })));
  const hit = async (pattern: string, not = '') => (await run(data, make(p('[].i'), `[].v ${not}LIKE '${pattern}'`))).text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).i);
  expect(await hit('0912*')).toEqual([0]);
  expect(await hit('0912%')).toEqual([0]);
  expect(await hit('*0912*')).toEqual([0, 2]);
  expect(await hit('*678')).toEqual([0, 3]);
  expect(await hit('09*3*')).toEqual([0, 1]);
  expect(await hit('912*')).toEqual([9]);
  expect(await hit('0912')).toEqual([]);
  expect(await hit('0912*', 'NOT ')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // 符號本身，以及不是萬用字元的符號
  expect(await hit('\\*\\*\\**')).toEqual([3]);
  expect(await hit('*\\%')).toEqual([4]);
  expect(await hit('a_b')).toEqual([5]);
  expect(await hit('a?b')).toEqual([]);
  expect(await hit('a.b*C')).toEqual([6]);
  expect(await hit('c:\\d*')).toEqual([7]);
  // 開頭與結尾不能重疊到同一段文字
  expect(await hit('ab*ba')).toEqual([]);
  expect(await hit('a*a')).toEqual([10]);
});

test('LIKE 的提示用資料裡的值示範，選了就能用', async () => {
  const known = (await scan(src('{"a":[{"p":"0912345678"}]}'), 'json')).rows.map((r) => ({ ...r, sample: '' }));
  const tips = (seen: string) => suggest('a[].p LIKE ', known, () => [{ put: literal('string', seen), note: '' }]);
  expect(tips('0912345678').map((x) => x.put)).toEqual(["'0912*'", "'*5678'", "'*0912*'"]);
  for (const v of ['0912345678', "it's", '50%*\\', '林雅婷']) for (const x of tips(v)) {
    const w = parseWhere(x.next, known);
    expect(w.test(() => v)).toBe(true);
    expect(w.test(() => 'zzzzzz')).toBe(false);
  }
  expect(suggest('a[].p li', known, () => []).map((x) => x.next)).toEqual(['a[].p LIKE ']);
});
