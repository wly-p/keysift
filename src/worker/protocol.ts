import type { Preview } from '../core/preview.ts';
import type { Recipe } from '../core/recipe.ts';
import type { ReplaceRequest } from '../core/replace.ts';
import type { JsonType, Row } from '../core/scan.ts';
import type { Text } from '../core/text.ts';
import type { Format } from '../core/tokenizer.ts';
import type { View } from '../core/view.ts';

export interface LineError { message: Text; context: string }
export interface PathRow extends Row {
  /** 前幾個不同的值 */
  values: { text: string; type: JsonType }[];
}
export interface OpenResult {
  format: Format;
  /** 掃描整份檔案得到的所有路徑 */
  rows: PathRow[];
  /** 前面一部分內容，供瀏覽 */
  view: View;
  errors: LineError[];
  errorCount: number;
  duplicateKeys: { count: number; paths: string[] };
}
export interface ExportSummary { records: number; errorCount: number; formulaCells: number; bytes: number; blob: Blob | null }

export interface Requests {
  open: { args: { file: Blob; name: string; mergePaths: string[] }; result: OpenResult };
  preview: { args: { recipe: Recipe }; result: Preview };
  export: { args: { recipe: Recipe; handle: FileSystemFileHandle | null }; result: ExportSummary };
  replace: { args: { request: ReplaceRequest }; result: { blob: Blob; count: number } };
}
export type Kind = keyof Requests;
export type ToWorker = { [K in Kind]: { id: number; kind: K } & Requests[K]['args'] }[Kind] | { id: number; kind: 'cancel' };
export type FromWorker =
  | { id: number; kind: 'progress'; bytes: number }
  | { id: number; kind: 'done'; result: unknown }
  | { id: number; kind: 'cancelled' }
  | { id: number; kind: 'error'; message: Text; context: string };
