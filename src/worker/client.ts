import { both, TextError, type Text } from '../core/text.ts';
import type { FromWorker, Kind, Requests } from './protocol.ts';

export class Cancelled extends Error {}
export class WorkerError extends TextError {
  context: string;
  constructor(text: Text, context: string) { super(text.zh, text.en); this.context = context; }
}
export interface Job<T> { result: Promise<T>; cancel(): void }

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
const waiting = new Map<number, { resolve(v: any): void; reject(e: Error): void; onProgress?: (n: number) => void }>();
let nextId = 1;

worker.onmessage = (ev: MessageEvent<FromWorker>) => {
  const m = ev.data;
  const w = waiting.get(m.id);
  if (!w) return;
  if (m.kind === 'progress') { w.onProgress?.(m.bytes); return; }
  waiting.delete(m.id);
  if (m.kind === 'done') w.resolve(m.result);
  else w.reject(m.kind === 'cancelled' ? new Cancelled() : new WorkerError(m.message, m.context));
};
worker.onerror = () => {
  for (const w of waiting.values()) w.reject(new WorkerError(both('背景程式發生錯誤，請重新整理頁面', 'Something went wrong in the background. Reload the page'), ''));
  waiting.clear();
};

export function request<K extends Kind>(kind: K, args: Requests[K]['args'], onProgress?: (bytes: number) => void): Job<Requests[K]['result']> {
  const id = nextId++;
  const result = new Promise<Requests[K]['result']>((resolve, reject) => waiting.set(id, { resolve, reject, onProgress }));
  worker.postMessage({ id, kind, ...args });
  return { result, cancel: () => worker.postMessage({ id, kind: 'cancel' }) };
}
