import { afterEach, expect, test, vi } from 'vitest';
import { copyLater, copyNow } from './copy.ts';

const setup = (allow: { write?: boolean; writeText?: boolean; exec?: boolean }) => {
  const log: string[] = [];
  const no = () => { throw new DOMException('blocked', 'NotAllowedError'); };
  vi.stubGlobal('ClipboardItem', class { data: Record<string, Promise<Blob>>; constructor(data: Record<string, Promise<Blob>>) { this.data = data; } });
  vi.stubGlobal('navigator', { clipboard: {
    write: async ([item]: { data: Record<string, Promise<Blob>> }[]) => { log.push('write'); if (!allow.write) no(); log.push(await (await item!.data['text/plain']!).text()); },
    writeText: async (s: string) => { log.push('writeText'); if (!allow.writeText) no(); log.push(s); },
  } });
  const area = { value: '', className: '', select() {}, remove() {} };
  vi.stubGlobal('document', { activeElement: null, body: { append() {} }, createElement: () => area, execCommand: () => { log.push('exec'); if (allow.exec) log.push(area.value); return !!allow.exec; } });
  return log;
};
afterEach(() => vi.unstubAllGlobals());

test('按下的當下就登記寫入，不等內容產生', async () => {
  const log = setup({ write: true });
  let ready = (_: string) => {};
  const job = copyLater(new Promise<string>((r) => { ready = r; }));
  expect(log).toEqual(['write']);
  ready('結果');
  await job;
  expect(log).toEqual(['write', '結果']);
});
test('被擋時依序改用其他方式，全部失敗才報錯', async () => {
  let log = setup({ writeText: true });
  await copyLater(Promise.resolve('a'));
  expect(log).toEqual(['write', 'writeText', 'a']);
  log = setup({ exec: true });
  await copyLater(Promise.resolve('b'));
  expect(log).toEqual(['write', 'writeText', 'exec', 'b']);
  setup({});
  await expect(copyLater(Promise.resolve('c'))).rejects.toThrow();
  await expect(copyLater(Promise.reject(new Error('取消')))).rejects.toThrow('取消');
});
test('內容準備好後再按一次，當下就複製', async () => {
  let log = setup({ exec: true });
  const job = copyNow('d');
  expect(log).toEqual(['exec', 'd']);
  await job;
  log = setup({ writeText: true });
  await copyNow('e');
  expect(log).toEqual(['exec', 'writeText', 'e']);
  setup({});
  await expect(copyNow('f')).rejects.toThrow();
});
