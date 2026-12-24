import { expect, test } from 'vitest';
import { previewOf } from './preview.ts';
import type { FieldRule, Output } from './recipe.ts';
import { scan } from './scan.ts';
import { Selection } from './select.ts';
import { bytesSource } from './source.ts';
import { exportTo } from './writers.ts';

const DATA = {
  id: 'r', meta: { id: 'm' },
  data: {
    orders: [
      { id: 1, user: { id: 7, phone: '091' }, tags: ['a', 'b'], paid: true },
      { id: 2, user: { id: 9, phone: '092' }, tags: [], paid: false },
      { id: 3, user: null, paid: true },
    ],
    customers: [{ id: 7 }], empty: {},
  },
};
async function open(json: unknown) {
  const source = bytesSource(new TextEncoder().encode(typeof json === 'string' ? json : JSON.stringify(json)));
  const { rows } = await scan(source, 'json');
  const recipe = (fields: FieldRule[], where = '', output: Partial<Output> = {}) => ({ version: 2 as const, name: '', fields, where, output: { format: 'json', shape: 'nested', indent: 'min', ...output } as Output });
  return {
    pick: new Selection(rows),
    async run(fields: FieldRule[], where = '', output: Partial<Output> = {}) {
      const parts: string[] = [];
      await exportTo(source, 'json', recipe(fields, where, output), (b) => { parts.push(new TextDecoder().decode(b, { stream: true })); });
      return parts.join('').trim();
    },
    preview: (fields: FieldRule[]) => previewOf(source, 'json', recipe(fields), { end: 1e9, items: {} }, { known: rows, readAll: true }),
  };
}
const paths = (fs: FieldRule[]) => fs.map((f) => f.path);

test('點物件或陣列的 key 就選整包', async () => {
  const { pick, run } = await open(DATA);
  expect(paths(pick.toggle([], 'data'))).toEqual(['data']);
  expect(JSON.parse(await run(pick.toggle([], 'data')))).toEqual({ data: DATA.data });
  expect(paths(pick.toggle([], 'data.orders'))).toEqual(['data.orders[]']);
  expect(JSON.parse(await run(pick.toggle([], 'data.orders'), 'data.orders[].paid = true'))).toEqual({ data: { orders: [DATA.data.orders[0], DATA.data.orders[2]] } });
  expect(JSON.parse(await run(pick.toggle([], 'data'), 'data.orders[].paid = true')).data.customers).toEqual(DATA.data.customers);
  expect(pick.toggle(pick.toggle([], 'data'), 'data')).toEqual([]);
});

test('整包裡再點一個 key，只拿掉那一個', async () => {
  const { pick, run } = await open(DATA);
  const all = pick.toggle([], 'data'), less = pick.toggle(all, 'data.orders[].user.phone');
  const want = structuredClone(DATA.data);
  for (const o of want.orders) delete (o.user as { phone?: string } | null)?.phone;
  expect(JSON.parse(await run(less))).toEqual({ data: want });
  const on = pick.covered(less);
  expect(on.has('data.orders[].user.phone')).toBe(false);
  expect(on.has('data')).toBe(false);
  expect(on.has('data.customers')).toBe(true);
  expect(on.has('data.orders[].user.id')).toBe(true);
  // 補回來就又是整包，再點一次整包全部取消
  const back = pick.toggle(less, 'data.orders[].user.phone');
  expect(pick.covered(back).has('data')).toBe(true);
  expect(pick.toggle(back, 'data')).toEqual([]);
  // 拿掉中間的一整層
  expect(JSON.parse(await run(pick.toggle(all, 'data.orders')))).toEqual({ data: { customers: DATA.data.customers, empty: {} } });
});

test('選過幾個 key 再選整包會合併，但脫敏與改名要留著', async () => {
  const { pick, run } = await open(DATA);
  expect(paths(pick.toggle([{ path: 'id' }, { path: 'data.orders[].id' }], 'data'))).toEqual(['id', 'data']);
  const masked: FieldRule = { path: 'data.orders[].user.phone', mask: { type: 'redact' } };
  const out = await run(pick.toggle([masked], 'data'));
  expect(out).not.toMatch(/091|092/);
  expect(JSON.parse(out).data.customers).toEqual(DATA.data.customers);
  expect(pick.covered(pick.toggle([masked], 'data')).has('data')).toBe(true);
});

test('整包裡的 key 可以從結果點開，單獨設定', async () => {
  const { pick, run, preview } = await open(DATA);
  const all = pick.toggle([], 'data');
  const lines = (await preview(all)).lines;
  expect(lines.find((l) => l.key === 'phone')!.path).toBe('data.orders[].user.phone');
  expect(pick.canon(lines.find((l) => l.key === 'tags')!.path!)).toBe('data.orders[].tags[]');
  // 沒選任何 key 時不能點
  expect((await preview([])).lines.every((l) => l.path === null)).toBe(true);
  const own = pick.own(all, 'data.orders[].user.phone').map((f) => (f.path.endsWith('phone') ? { ...f, key: 'tel', mask: { type: 'redact' } as const } : f));
  expect(JSON.parse(await run(own)).data.orders[0].user).toEqual({ id: 7, tel: '***' });
  expect(pick.covered(own).has('data')).toBe(true);
});

test('表格與攤平把整包展開成一欄一欄', async () => {
  const { pick, run } = await open(DATA);
  const fields = pick.leaves(pick.toggle([], 'data.orders'));
  expect(paths(fields)).toEqual(['data.orders[].id', 'data.orders[].user.id', 'data.orders[].user.phone', 'data.orders[].tags[]', 'data.orders[].paid']);
  expect((await run(fields, '', { format: 'csv', bom: false })).split('\r\n')[0]).toBe('id,user_id,user_phone,tags,paid');
});

test('動態 key 與內容混雜的整包，輸出和原文一樣', async () => {
  const users = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`u${i}`, { n: i, p: 'x' }]));
  const a = await open({ users, z: 1 });
  expect(JSON.parse(await a.run(a.pick.toggle([], 'users')))).toEqual({ users });
  const less = JSON.parse(await a.run(a.pick.toggle(a.pick.toggle([], 'users'), 'users{}.p')));
  expect(Object.keys(less.users)).toHaveLength(250);
  expect(less.users.u3).toEqual({ n: 3 });
  // 點動態 key 的名稱不會讓整包的內容不見
  expect(JSON.parse(await a.run(a.pick.toggle(a.pick.toggle([], 'users'), 'users{}.$key')))).toEqual({ users });
  const mixed = '{"d":{"u":[{"p":{"a":1}},{"p":null},{"p":{}},{"p":"x"},{"p":[1]},{},3,null],"g":[[1],[{"x":1}]],"":2}}';
  const b = await open(mixed);
  expect(await b.run(b.pick.toggle([], 'd'))).toBe(mixed);
});

test('整包改過名後，再動裡面的 key 不會變回原名', async () => {
  const { pick, run } = await open(DATA);
  const phone = 'data.orders[].user.phone', user = 'data.orders[].user';
  const rename = (fs: FieldRule[]) => pick.own(fs, user).map((f) => (f.path === user ? { ...f, key: 'buyer' } : f));
  const all = rename(pick.toggle([], 'data'));
  const mask = pick.own(all, phone).map((f) => (f.path === phone ? { ...f, mask: { type: 'redact' } as const } : f));
  expect(JSON.parse(await run(mask)).data.orders[0].buyer).toEqual({ id: 7, phone: '***' });
  expect(JSON.parse(await run(mask)).data.orders[2]).toEqual({ id: 3, buyer: null, paid: true });
  expect(pick.covered(mask).has('data')).toBe(true);
  const less = pick.toggle(all, phone);
  expect(JSON.parse(await run(less)).data.orders[0].buyer).toEqual({ id: 7 });
  expect(pick.covered(less).has(user)).toBe(false);
  // 重新選整包：名稱與脫敏都還在，內容補齊
  for (const back of [pick.toggle(less, user), pick.toggle(less, 'data')]) {
    expect(JSON.parse(await run(back)).data.orders[0].buyer).toEqual({ id: 7, phone: '091' });
    expect(pick.covered(back).has('data')).toBe(true);
  }
  const again = JSON.parse(await run(pick.toggle(pick.toggle(mask, 'data.orders[].id'), 'data')));
  expect(again.data.orders[0]).toMatchObject({ id: 1, buyer: { id: 7, phone: '***' } });
  // 裡面全部拿掉，不能又變回輸出整包
  const none = pick.toggle(pick.toggle(rename([{ path: user }]), phone), user + '.id');
  expect(none).toEqual([]);
  expect(pick.remove(less, user).some((f) => f.path.startsWith(user))).toBe(false);
  expect(paths(pick.leaves(less))).not.toContain(user);
});
