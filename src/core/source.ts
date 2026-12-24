import { both } from './text.ts';
import { JsonReader, type Format, type Handler, JsonError } from './tokenizer.ts';

/** 可以重複從頭讀取的來源 */
export interface Source {
  size: number;
  open(): AsyncIterable<Uint8Array>;
}

export interface RunOptions {
  signal?: AbortSignal;
  onProgress?: (bytes: number) => void;
}

export interface ReadResult { errors: JsonError[]; errorCount: number }

export function blobSource(blob: Blob): Source {
  return {
    size: blob.size,
    async *open() {
      const reader = blob.stream().getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    },
  };
}

export function bytesSource(bytes: Uint8Array, chunkSize = 65536): Source {
  return {
    size: bytes.length,
    async *open() {
      for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.subarray(i, i + chunkSize);
    },
  };
}

const pause = () => new Promise<void>((r) => setTimeout(r, 0));

/** 讀完整個來源並送進 handler。afterChunk 回傳 false 代表可以提早停止。 */
export async function readSource(
  source: Source, format: Format, handler: Handler, opts: RunOptions = {},
  afterChunk?: () => boolean | Promise<boolean>,
): Promise<ReadResult> {
  const reader = new JsonReader(handler, format);
  let bytes = 0;
  let last = performance.now();
  try {
    let stopped = false;
    for await (const chunk of source.open()) {
      opts.signal?.throwIfAborted();
      reader.write(chunk);
      bytes += chunk.length;
      if (afterChunk && !(await afterChunk())) { stopped = true; break; }
      if (performance.now() - last > 80) {
        opts.onProgress?.(bytes);
        await pause(); // 讓 Worker 有機會收到取消訊息
        last = performance.now();
      }
    }
    opts.signal?.throwIfAborted();
    if (!stopped) {
      reader.end();
      await afterChunk?.();
    }
  } catch (e) {
    if (e instanceof JsonError) await locate(source, [e]);
    throw e;
  }
  await locate(source, reader.errors);
  return { errors: reader.errors, errorCount: reader.errorCount };
}

/** 重讀檔案，把位元組位置換成行、欄與附近內容。只有出錯時才需要。 */
export async function locate(source: Source, errors: JsonError[]): Promise<void> {
  if (!errors.length) return;
  const targets = [...errors].sort((a, b) => a.offset - b.offset);
  const near = targets.map(() => [] as number[]);
  const lastNeeded = targets.at(-1)!.offset + 20;
  let pos = 0, line = 1, column = 1, next = 0, bom = false;
  const mark = () => {
    while (next < targets.length && targets[next]!.offset <= pos) {
      targets[next]!.line = line;
      targets[next]!.column = column;
      next++;
    }
  };
  for await (const chunk of source.open()) {
    const base = pos;
    for (let i = 0; i < chunk.length && next < targets.length; i++) {
      mark();
      const b = chunk[i]!;
      pos++;
      if (b === 10) { line++; column = 1; }
      else if (pos === 1 && b === 0xef) bom = true;
      else if ((b & 0xc0) !== 0x80) column++;
    }
    targets.forEach((t, k) => {
      const from = Math.max(t.offset - 40, base, bom ? 3 : 0), to = Math.min(t.offset + 20, base + chunk.length);
      for (let p = from; p < to; p++) near[k]!.push(chunk[p - base]!);
    });
    pos = base + chunk.length;
    if (pos >= lastNeeded) break;
  }
  mark();
  targets.forEach((t, k) => {
    t.context = new TextDecoder().decode(new Uint8Array(near[k]!)).replace(/^\uFFFD+|\uFFFD+$/g, '');
    t.text = both(`第 ${t.line} 行，第 ${t.column} 欄：${t.text.zh}`, `Line ${t.line}, column ${t.column}: ${t.text.en}`);
    t.message = t.text.zh;
  });
}
