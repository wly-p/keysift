import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { partial } from './mask.ts';
import { appendKey, formatPath, parsePath } from './path.ts';
import { checkRecipe, jsonlProblem, parseRecipe, recipeWarnings, type FieldRule, type Output, type Recipe } from './recipe.ts';
import { scan, type ScanResult } from './scan.ts';
import { bytesSource } from './source.ts';
import type { Format } from './tokenizer.ts';
import { exportTo } from './writers.ts';

const orders = readFileSync(new URL('../../fixtures/orders.json', import.meta.url));
const enc = (s: string) => new TextEncoder().encode(s);
const src = (s: string | Uint8Array, chunk = 65536) => bytesSource(typeof s === 'string' ? enc(s) : s, chunk);

// 這個配方檔是第 1 版格式，載入後的輸出必須和原本相同
const recipe = parseRecipe(readFileSync(new URL('../../fixtures/訂單匯出.keysift.json', import.meta.url), 'utf8'));
recipe.output.bom = false;
const make = (fields: (string | FieldRule)[], output: Partial<Output> = {}): Recipe => ({
  version: 2, name: '', where: '',
  fields: fields.map((f) => (typeof f === 'string' ? { path: f } : f)),
  output: { format: 'jsonl', shape: 'flat', indent: 'min', bom: false, ...output },
});
async function run(input: string | Uint8Array, r: Recipe, format: Format = 'json', chunk = 65536) {
  const parts: Uint8Array[] = [];
  const res = await exportTo(src(input, chunk), format, r, (b) => { parts.push(b); });
  return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(Buffer.concat(parts)), res };
}
const table = (r: ScanResult) => r.rows.map((x) => [x.path, x.count, x.types]);
const fail = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as Error & { line: number; column: number; context: string }; } throw new Error('應該要失敗'); };

const FLAT = `{"order_id":12345678901234567890,"email":"user_001","phone":"*******678","skus":["A1","B2"],"note":"請按門鈴"}
{"order_id":2,"email":"user_002","phone":null,"skus":[]}
{"order_id":3,"email":"user_001","skus":["C3"],"note":"say \\"hi\\", ok"}
`;
const NESTED = `{"order_id":12345678901234567890,"user":{"email":"user_001","phone":"*******678"},"items":[{"skus":"A1"},{"skus":"B2"}],"note":"請按門鈴"}
{"order_id":2,"user":{"email":"user_002","phone":null},"items":[]}
{"order_id":3,"user":{"email":"user_001"},"items":[{"skus":"C3"}],"note":"say \\"hi\\", ok"}
`;
const CSV = [
  'order_id,email,phone,skus,note',
  '12345678901234567890,user_001,*******678,"[""A1"",""B2""]",請按門鈴',
  '2,user_002,,[],',
  '3,user_001,,"[""C3""]","say ""hi"", ok"', '',
].join('\r\n');

describe('標準答案', () => {
  test.each([1, 7, 64, 65536])('每段 %i 位元組：結構表', async (chunk) => {
    const r = await scan(src(orders, chunk), 'json');
    expect(table(r)).toEqual([
      ['meta', 1, { object: 1 }],
      ['meta.total', 1, { number: 1 }],
      ['orders', 1, { array: 1 }],
      ['orders[]', 3, { object: 3 }],
      ['orders[].id', 3, { number: 3 }],
      ['orders[].user', 3, { object: 3 }],
      ['orders[].user.email', 3, { string: 3 }],
      ['orders[].user.phone', 2, { string: 1, null: 1 }],
      ['orders[].items', 3, { array: 3 }],
      ['orders[].items[]', 3, { object: 3 }],
      ['orders[].items[].sku', 3, { string: 3 }],
      ['orders[].items[].price', 3, { number: 3 }],
      ['orders[].note', 2, { string: 2 }],
    ]);
    expect(r.samples.get('orders[].id')![0]).toEqual({ text: '12345678901234567890', type: 'number', at: 'orders[0].id', nth: 1 });
    expect(r.samples.get('orders[].items[]')!.map((s) => [s.text, s.at])).toEqual([
      ['{"sku":"A1","price":1.10}', 'orders[0].items[0]'],
      ['{"sku":"B2","price":20}', 'orders[0].items[1]'],
      ['{"sku":"C3","price":5}', 'orders[2].items[0]'],
    ]);
    expect(r.samples.get('orders[].items')!.map((s) => s.text)[1]).toBe('[]');
  });
  test.each([1, 7, 64, 65536])('每段 %i 位元組：三種輸出', async (chunk) => {
    const out = (o: Partial<Output>) => run(orders, { ...recipe, output: { ...recipe.output, ...o } }, 'json', chunk).then((r) => r.text);
    expect(await out({ format: 'jsonl' })).toBe(FLAT);
    expect(await out({ format: 'jsonl', shape: 'nested' })).toBe(NESTED);
    expect(await out({ format: 'csv' })).toBe(CSV);
    expect(await out({ format: 'csv', bom: true })).toBe('\uFEFF' + CSV);
    expect(await out({ format: 'json', indent: 'min' })).toBe('[' + FLAT.trimEnd().replaceAll('}\n{', '},{') + ']\n');
  });
  test('價格保留 1.10', async () => {
    expect((await run(orders, make(['orders[].items[].price']))).text.split('\n')[0]).toBe('{"items_price":[1.10,20]}');
  });
});

describe('路徑', () => {
  test('特殊 key 可以來回轉換', () => {
    for (const k of ['a.b', '', 'x[]', '{}', '"q"', "it's", '$key', 'a\\"]b', '中文', ' ', '__proto__']) {
      const p = appendKey('r[]', k);
      expect(formatPath(parsePath(p))).toBe(p);
      expect(parsePath(p).at(-1)).toEqual({ t: 'key', k });
    }
    expect(appendKey('', 'a.b')).toBe('["a.b"]');
    expect(() => parsePath('a..b')).toThrow();
    expect(() => parsePath('a[0]')).toThrow();
  });
});

describe('脫敏', () => {
  test('部分遮蔽', () => {
    expect(['12', '123', '1234', ''].map((s) => partial(s, 3))).toEqual(['**', '***', '*234', '']);
    expect(partial('王小明😀', 1)).toBe('***😀');
    expect(partial('abc', 0)).toBe('***');
  });
  test('群組共用代號；數字與布林轉字串；混合型別的物件不外洩', async () => {
    const mask = { type: 'alias', group: 'p' } as const;
    const r = make([{ path: '[].b', mask }, { path: '[].a', mask }, { path: '[].c', mask: { type: 'redact' } }]);
    expect((await run('[{"a":"x","b":"y","c":1.10},{"a":"y","b":{"s":"secret"},"c":true},{"b":7}]', r)).text).toBe(
      '{"b":"p_001","a":"p_002","c":"***"}\n{"b":"***","a":"p_001","c":"***"}\n{"b":"p_003"}\n');
  });
  test('兩種形狀的代號一致，依勾選順序編號', async () => {
    const mask = { type: 'alias', group: 'p' } as const;
    const input = '[{"a":"1","z":"2"},{"a":"3","z":"1"}]';
    const f: FieldRule[] = [{ path: '[].z', mask }, { path: '[].a', mask }];
    expect((await run(input, make(f))).text).toBe('{"z":"p_001","a":"p_002"}\n{"z":"p_002","a":"p_003"}\n');
    expect((await run(input, make(f, { shape: 'nested' }))).text).toBe('{"a":"p_002","z":"p_001"}\n{"a":"p_003","z":"p_002"}\n');
  });
  test('同時選整個物件與其下的脫敏欄位時，原值不會從物件外洩', async () => {
    const f: FieldRule[] = [{ path: '[].user' }, { path: '[].user.email', mask: { type: 'redact' } }];
    const input = '[{"user":{"email":"a@x.com","n":1}},{"user":"a@x.com"}]';
    expect((await run(input, make(f))).text).toBe('{"user":"***","user_email":"***"}\n{"user":"a@x.com"}\n');
    expect((await run(input, make(f, { shape: 'nested' }))).text).toBe('{"user":{"email":"***"}}\n{"user":"a@x.com"}\n');
    expect((await run(input, make(['[].user', '[].user.email']))).text.split('\n')[0]).toBe('{"user":{"email":"a@x.com","n":1},"user_email":"a@x.com"}');
  });
});

describe('缺值與形狀', () => {
  test('陣列缺值補 null，欄位可以對齊', async () => {
    const input = '[{"i":[{"s":"A"},{"p":2},null,5]},{"i":"x"},{"i":null},{}]';
    expect((await run(input, make(['[].i[].s', '[].i[].p']))).text).toBe('{"i_s":["A",null,null,null],"i_p":[null,2,null,null]}\n{}\n{}\n{}\n');
    expect((await run(input, make(['[].i[].s'], { shape: 'nested' }))).text).toBe('{"i":[{"s":"A"},{},null,null]}\n{}\n{"i":null}\n{}\n');
  });
  test('陣列元素改名', async () => {
    const f: FieldRule[] = [{ path: '[].t[]', key: 'tags', mask: { type: 'partial', keepLast: 1 } }];
    for (const shape of ['flat', 'nested'] as const) expect((await run('[{"t":["ab","cd"]}]', make(f, { shape }))).text).toBe('{"tags":["*b","*d"]}\n');
  });
  test('重複的名稱自動加上編號，不會互相蓋掉', async () => {
    const input = '[{"a":{"x":1},"b":{"x":2},"q":3}]';
    expect((await run(input, make([{ path: '[].a.x', column: 'x' }, { path: '[].b.x', column: 'x' }]))).text).toBe('{"x":1,"x_2":2}\n');
    expect((await run(input, make(['[].a.x', { path: '[].q', key: 'a' }], { shape: 'nested' }))).text).toBe('{"a":{"x":1},"a_2":3}\n');
    expect(checkRecipe(make(['[].a', '[].a']))).toHaveLength(1);
  });
  test('根節點是物件時整份算一筆；重複 key 採用最後一個', async () => {
    expect((await run('{"a":1,"b":2,"a":3}', make(['a']))).text).toBe('{"a":3}\n');
    const tree = { format: 'json', shape: 'nested' } as const;
    expect((await run('{"a":1,"b":2,"a":3}', make(['a'], tree))).text).toBe('{"a":3}\n');
    expect((await run('{"a":{"b":1,"b":2},"l":[1],"a":{"b":3,"c":4,"c":5},"l":[2]}', make([], tree))).text).toBe('{"a":{"b":3,"c":5},"l":[2]}\n');
    const r = await scan(src('[{"a":1,"a":2},{"a":3}]'), 'json');
    expect(r.duplicateKeys).toEqual({ count: 1, paths: ['[0].a'] });
  });
  test('CSV 公式提示、換行與單一空欄位', async () => {
    const input = '[{"a":"=1+1"},{"a":-5},{"a":"x\\ny"},{}]';
    const plain = await run(input, make(['[].a'], { format: 'csv' }));
    expect(plain.text).toBe('a\r\n=1+1\r\n-5\r\n"x\ny"\r\n""\r\n');
    expect(plain.res.formulaCells).toBe(1);
    expect((await run(input, make(['[].a'], { format: 'csv', escapeFormula: true }))).text).toContain("'=1+1\r\n-5");
  });
});

describe('格式', () => {
  test('根陣列、BOM、空陣列、含點的 key', async () => {
    for (const chunk of [1, 2, 99]) {
      const r = await scan(src('\uFEFF[{"a.b":1}]', chunk), 'json');
      expect(r.rows.map((x) => x.path)).toEqual(['[]', '[]["a.b"]']);
    }
    expect((await scan(src('[]'), 'json')).rows).toEqual([]);
    expect((await run('[]', make(['[].a'], { format: 'json' }))).text).toBe('[]\n');
    expect((await run('[{"a.b":1.0}]', make(['[]["a.b"]']))).text).toBe('{"a.b":1.0}\n');
  });
  test('空檔案', async () => {
    expect((await fail(scan(src(''), 'json'))).message).toContain('檔案是空的');
    expect((await fail(scan(src(' \n'), 'json'))).message).toContain('檔案是空的');
    expect((await scan(src(''), 'jsonl')).rows).toEqual([]);
  });
  test.each([1, 7, 64])('JSONL 略過錯誤行並撤銷影響（每段 %i）', async (chunk) => {
    const input = '{"a":1}\n{"a":2,"only":[{"x":1}],"b":}\n\n{"a":"中\n{"a":4} 5\n{"a":3}';
    const r = await scan(src(input, chunk), 'jsonl');
    expect(table(r)).toEqual([['[]', 2, { object: 2 }], ['[].a', 2, { number: 2 }]]);
    expect(r.errors.map((e) => e.line)).toEqual([2, 4, 5]);
    expect(r.errors[0]!.column).toBe(29);
    expect(r.samples.get('[].a')!.map((s) => [s.text, s.nth])).toEqual([['1', 1], ['3', 2]]);
    const out = await run(input, make([{ path: '[].a', mask: { type: 'alias', group: 'g' } }]), 'jsonl', chunk);
    expect(out.text).toBe('{"a":"g_001"}\n{"a":"g_002"}\n');
    expect(out.res.errorCount).toBe(3);
  });
  test('副檔名是 .json 但內容是 JSONL 時自動辨認', async () => {
    expect((await scan(src('{"a":1}\n{"a":2}\n'), 'json')).format).toBe('jsonl');
    expect((await scan(src('{"a":1}\n'), 'json')).format).toBe('json');
    expect((await scan(src('1\n2\n'), 'json')).format).toBe('jsonl');
  });
  test.each([1, 7, 64])('錯誤位置（每段 %i）', async (chunk) => {
    const at = async (s: string) => { const e = await fail(scan(src(s, chunk), 'json')); return [e.line, e.column]; };
    expect(await at('{"a":1,\n "中文": x}')).toEqual([2, 8]);
    expect(await at('{"a":1')).toEqual([1, 7]);
    expect(await at('{"a":"中文')).toEqual([1, 9]);
    expect(await at('[1 2]')).toEqual([1, 4]);
    expect(await at('[1,]')).toEqual([1, 4]);
    expect(await at('{"a":1]')).toEqual([1, 7]);
    expect(await at('{"a" 1}')).toEqual([1, 6]);
    expect(await at('[01]')).toEqual([1, 3]);
    expect(await at('\uFEFF[x]')).toEqual([1, 2]);
    expect(await at('{"a":1} {"a":2}')).toEqual([1, 9]);
    expect((await fail(scan(src('{"a":1,\n "中文": x}', chunk), 'json'))).context).toContain('"中文": x}');
  });
  test('不是 UTF-8', async () => {
    expect((await fail(scan(src(new Uint8Array([91, 34, 0xa4, 0xa4, 34, 93])), 'json'))).message).toContain('UTF-8');
    expect((await fail(scan(src(new Uint8Array([0xff, 0xfe, 91, 0])), 'json'))).message).toContain('UTF-16');
  });
  test('巢狀 1,000 層', async () => {
    const deep = '['.repeat(1000) + '1' + ']'.repeat(1000);
    expect((await scan(src(deep), 'json')).rows).toHaveLength(1000);
    expect((await run(`{"a":${deep}}`, make(['a']))).text).toBe(`{"a":${deep}}\n`);
    expect((await fail(scan(src('['.repeat(5000)), 'json'))).message).toContain('巢狀超過');
  });
});

describe('動態 key', () => {
  const users = (n: number) => `{"users":{${Array.from({ length: n }, (_, i) => `"u${i}":{"name":"n${i}"}`).join(',')}}}`;
  test('超過 200 個才合併', async () => {
    expect((await scan(src(users(200)), 'json')).rows).toHaveLength(401);
    const r = await scan(src(users(300)), 'json');
    expect(table(r)).toEqual([
      ['users', 1, { object: 1 }], ['users{}', 300, { object: 300 }],
      ['users{}.$key', 300, { string: 300 }], ['users{}.name', 300, { string: 300 }],
    ]);
    expect(r.samples.get('users{}.$key')!.map((s) => s.text)).toEqual(Array.from({ length: 20 }, (_, i) => `u${i}`));
    expect(r.samples.get('users{}.name')![19]!.at).toBe('users.u19.name');
  });
  test('配方使用 {} 時不看數量', async () => {
    const r = await scan(src(users(2)), 'json', { mergePaths: ['users{}'] });
    expect(r.rows.map((x) => x.path)).toEqual(['users', 'users{}', 'users{}.$key', 'users{}.name']);
  });
  test('$key 可以輸出與脫敏', async () => {
    const k: FieldRule = { path: 'users{}.$key', key: 'id', mask: { type: 'alias', group: 'u' } };
    expect((await run(users(2), make([k, 'users{}.name']))).text).toBe('{"id":"u_001","name":"n0"}\n{"id":"u_002","name":"n1"}\n');
    expect((await run(users(1), make([k, 'users{}.name'], { shape: 'nested' }))).text).toBe('{"id":"u_001","name":"n0"}\n');
    expect((await run(users(2), make([k, 'users{}.name'], { format: 'json', shape: 'nested' }))).text).toBe('{"users":{"u_001":{"name":"n0"},"u_002":{"name":"n1"}}}\n');
    expect(checkRecipe(make(['[].$key']))).toHaveLength(1);
    expect(recipeWarnings(make(['users{}.$key', { path: 'users{}.name', mask: { type: 'redact' } }], { shape: 'nested' }))).toHaveLength(1);
  });
});

test('配方檔：看不懂的脫敏方式必須擋下', () => {
  expect(parseRecipe(JSON.stringify(recipe))).toEqual(recipe);
  const bad = { ...recipe, fields: [{ path: 'a', mask: { type: 'hash' } }] };
  expect(() => parseRecipe(JSON.stringify(bad))).toThrow('脫敏');
  expect(() => parseRecipe('{"version":3}')).toThrow('版本');
  expect(() => parseRecipe(JSON.stringify({ ...recipe, where: 1 }))).toThrow('where');
});
test('第 1 版配方的過濾條件換成查詢', () => {
  const op = (o: string, value?: string) => parseRecipe(JSON.stringify({ version: 1, recordPath: 'a[]', fields: [], output: { format: 'csv', shape: 'flat' }, filters: [{ path: 'b c', op: o, value }] })).where;
  expect(['eq', 'ne', 'gt', 'lt'].map((o) => op(o, "it's"))).toEqual(['=', '!=', '>', '<'].map((o) => `["a"][]["b c"] ${o} 'it''s'`));
  expect([op('eq', '1.10'), op('contains', 'x'), op('exists'), op('empty')].map((x) => x.replace('["a"][]["b c"] ', ''))).toEqual(['= 1.10', "LIKE '%x%'", 'IS NOT NULL', 'IS NULL']);
  expect(() => op('like')).toThrow('過濾');
});
test('JSONL 只能輸出同一份清單', () => {
  const out = { shape: 'nested' } as const;
  expect(jsonlProblem(make(['a[].x', 'a[].b[].y'], out), false)).toBe('');
  expect(jsonlProblem(make(['a[].x', 'z'], out), false)).not.toBe('');
  expect(jsonlProblem(make(['a[].x', 'z']), false)).toBe('');
  expect(jsonlProblem(make([], out), true)).toBe('');
});
