// 結果的前面一部分，以及左邊哪些資料被條件濾掉
import { extract, type ListCount } from './extract.ts';
import { planOf } from './names.ts';
import type { Recipe } from './recipe.ts';
import type { Source } from './source.ts';
import type { Format } from './tokenizer.ts';
import type { View } from './view.ts';
import { parseWhere } from './where.ts';
import { LineWriter, type ExtractOptions, type OutLine } from './writers.ts';

export const PREVIEW_LINES = 5000;
export const PREVIEW_ROWS = 100;

export interface Preview {
  lines: OutLine[];
  cells: (string | null)[][];
  /** 沒有顯示全部 */
  more: boolean;
  formulaCells: number;
  counts: ListCount[];
  rows: { seen: number; kept: number };
  /** 每一份清單中，被條件濾掉的是第幾個（從 0 開始），只到左邊顯示的範圍 */
  hidden: Record<string, number[]>;
  /** 沒有清單，而且整份都不符合條件 */
  noMatch: boolean;
  /** false：檔案太大，只讀到湊滿預覽為止 */
  complete: boolean;
}

export async function previewOf(
  source: Source, format: Format, recipe: Recipe, view: Pick<View, 'end' | 'items'>, opts: ExtractOptions & { readAll: boolean },
): Promise<Preview> {
  const plan = planOf(recipe, parseWhere(recipe.where, opts.known ?? null).fields);
  const out = new LineWriter(recipe, plan, PREVIEW_LINES, PREVIEW_ROWS);
  const hidden: Record<string, number[]> = {};
  out.begin();
  const res = await extract(source, format, recipe, out, {
    ...opts, trace: true,
    onItem: (base, index, kept) => { if (!kept && index < (view.items[base] ?? 0)) (hidden[base] ??= []).push(index); },
    afterChunk: (bytes) => opts.readAll || !out.full || bytes < view.end,
  });
  if (!res.stopped) out.end();
  const more = plan.csv ? res.rows.kept > out.cells.length : out.full;
  if (out.lines.length > PREVIEW_LINES) out.lines.length = PREVIEW_LINES;
  return {
    lines: out.lines, cells: out.cells, more: more || res.stopped, formulaCells: out.formulaCells,
    counts: res.counts, rows: res.rows, hidden, noMatch: res.noMatch, complete: !res.stopped,
  };
}
