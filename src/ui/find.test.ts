import { expect, test } from 'vitest';
import { bytesSource } from '../core/source.ts';
import { buildView } from '../core/view.ts';
import { findAll, hiddenLines } from './find.ts';

const view = await buildView(bytesSource(new TextEncoder().encode('{"id":"a","list":[{"id":"a1"},{"id":"b"},{"id":"a2"}]}')), 'json', new Set());
const { lines } = view;
const off = hiddenLines(lines, { 'list[]': [1, 2] }, false);
const find = { text: 'a', regex: false, matchCase: false };
const seen = (skip: Uint8Array | null, replacing: boolean) => findAll(lines, skip, find, 'x', replacing).map((h) => lines[h.line]!.text);

test('被濾掉的只標記，不影響其他行', () => {
  expect(lines.filter((_, i) => off[i]).map((l) => l.text)).toEqual(['{', 'b', '}', '{', 'a2', '}']);
  expect([...off].filter(Boolean)).toEqual([2, 1, 1, 2, 1, 1]); // 每一段的第一行標「不符合」
  expect(hiddenLines(lines, {}, false).some(Boolean)).toBe(false);
  expect(hiddenLines(lines, {}, true).join('')).toBe('2' + '1'.repeat(lines.length - 1));
});
test('搜尋涵蓋被濾掉的，取代只看符合條件的', () => {
  expect(seen(null, false)).toEqual(['a', 'a1', 'a2']);
  expect(seen(off, true)).toEqual(['a', 'a1']);
});
