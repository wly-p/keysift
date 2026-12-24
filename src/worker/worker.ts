/// <reference lib="webworker" />
import { formatPath } from '../core/path.ts';
import { previewOf } from '../core/preview.ts';
import { applyPatches, planReplace } from '../core/replace.ts';
import { scan, type Sample } from '../core/scan.ts';
import { blobSource, type RunOptions, type Source } from '../core/source.ts';
import { both, TextError, textOf } from '../core/text.ts';
import { JsonError, type Format } from '../core/tokenizer.ts';
import type { Value } from '../core/value.ts';
import { buildView, type View } from '../core/view.ts';
import { exportTo } from '../core/writers.ts';
import type { ExportSummary, FromWorker, OpenResult, PathRow, ToWorker } from './protocol.ts';

/** 小於這個大小就讀完整份，才能算出總共符合幾筆 */
const COUNT_ALL_BYTES = 20e6;
const post = (m: FromWorker) => self.postMessage(m);

interface Loaded {
  source: Source;
  format: Format;
  view: Pick<View, 'end' | 'items'>;
  known: PathRow[];
  duplicates: boolean;
  /** 不在清單裡的值，換設定時不用重讀 */
  cache: Map<string, Value>;
}
let loaded: Loaded | null = null;

/** 前幾個不同的值，供輸入條件時提示 */
function distinct(samples: Sample[]): PathRow['values'] {
  const seen = new Map<string, PathRow['values'][number]>();
  for (const { text, type } of samples) if (type !== 'null' && !text.endsWith('…')) seen.set(`${type} ${text}`, { text, type });
  return [...seen.values()].slice(0, 9);
}

let current: { id: number; abort: AbortController } | null = null;

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  if (m.kind === 'cancel') {
    if (current?.id === m.id) current.abort.abort();
    return;
  }
  // 一次只做一件讀檔工作，新的會取代舊的
  current?.abort.abort();
  const abort = new AbortController();
  current = { id: m.id, abort };
  const opts: RunOptions = { signal: abort.signal, onProgress: (bytes) => post({ id: m.id, kind: 'progress', bytes }) };
  handle(m, opts).then(
    (result) => post(abort.signal.aborted ? { id: m.id, kind: 'cancelled' } : { id: m.id, kind: 'done', result }),
    (e: unknown) => {
      if (abort.signal.aborted) { post({ id: m.id, kind: 'cancelled' }); return; }
      const unreadable = e instanceof DOMException && e.name === 'NotReadableError';
      post({
        id: m.id, kind: 'error',
        message: unreadable ? both('無法讀取檔案，它可能已被修改或移動，請重新開啟', 'Can’t read the file. It may have been changed or moved, so open it again') : textOf(e),
        context: e instanceof JsonError ? e.context ?? '' : '',
      });
    },
  );
};

async function handle(m: Exclude<ToWorker, { kind: 'cancel' }>, opts: RunOptions): Promise<unknown> {
  if (m.kind === 'open') {
    const next = blobSource(m.file);
    const r = await scan(next, /\.(jsonl|ndjson)$/i.test(m.name) ? 'jsonl' : 'json', { ...opts, mergePaths: m.mergePaths });
    const dynamic = new Set(r.rows.filter((x) => x.segs.at(-1)!.t === 'dyn').map((x) => formatPath(x.segs.slice(0, -1))));
    const view = await buildView(next, r.format, dynamic, opts);
    opts.signal?.throwIfAborted();
    const rows = r.rows.map((x) => ({ ...x, values: distinct(r.samples.get(x.path) ?? []) }));
    loaded = { source: next, format: r.format, view: { end: view.end, items: view.items }, known: rows, duplicates: r.duplicateKeys.count > 0, cache: new Map() };
    return {
      format: r.format, view, rows, errorCount: r.errorCount, duplicateKeys: r.duplicateKeys,
      errors: r.errors.map((e) => ({ message: e.text, context: e.context ?? '' })),
    } satisfies OpenResult;
  }
  if (!loaded) throw new TextError('還沒有開啟檔案', 'No file is open yet');
  const { source, format, view, known, duplicates, cache } = loaded;
  const all = { ...opts, known, duplicates, cache };
  if (m.kind === 'preview') return previewOf(source, format, m.recipe, view, { ...all, readAll: source.size <= COUNT_ALL_BYTES });
  if (m.kind === 'replace') {
    const { patches, count } = await planReplace(source, format, m.request, all);
    // 每 4 MB 收成一個 Blob，由瀏覽器決定放在記憶體或磁碟
    const blobs: Blob[] = [];
    let parts: Uint8Array<ArrayBuffer>[] = [], bytes = 0;
    const pack = () => { blobs.push(new Blob(parts)); parts = []; bytes = 0; };
    for await (const b of applyPatches(source, patches, opts.signal)) {
      parts.push(b as Uint8Array<ArrayBuffer>);
      bytes += b.length;
      if (bytes > 4e6) pack();
    }
    pack();
    return { blob: new Blob(blobs), count };
  }
  const { recipe, handle } = m;
  if (handle) {
    // 寫到暫存檔，close 之後才取代目標；失敗或取消時原檔不變
    const file = await handle.createWritable();
    try {
      const r = await exportTo(source, format, recipe, (b) => file.write(b), all);
      opts.signal?.throwIfAborted();
      await file.close();
      return { records: r.records, errorCount: r.errorCount, formulaCells: r.formulaCells, bytes: r.bytes, blob: null } satisfies ExportSummary;
    } catch (e) {
      await file.abort().catch(() => {});
      throw e;
    }
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const r = await exportTo(source, format, recipe, (b) => { parts.push(b); }, all);
  return { records: r.records, errorCount: r.errorCount, formulaCells: r.formulaCells, bytes: r.bytes, blob: new Blob(parts) } satisfies ExportSummary;
}
