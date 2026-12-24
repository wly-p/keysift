// 用法：npm run bench -- fixtures/generated/100mb.json
import { createReadStream, statSync } from 'node:fs';
import { scan } from '../src/core/scan.ts';
import { exportTo } from '../src/core/writers.ts';
import type { Source } from '../src/core/source.ts';
import type { Recipe } from '../src/core/recipe.ts';

for (const file of process.argv.slice(2)) {
  const source: Source = { size: statSync(file).size, open: () => createReadStream(file) };
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
  let t = performance.now();
  const r = await scan(source, file.endsWith('.jsonl') ? 'jsonl' : 'json');
  const scanTime = performance.now() - t;
  const scanPeak = peak;
  peak = 0;
  const list = r.format === 'jsonl' ? '[]' : 'orders[]';
  const recipe: Recipe = {
    version: 2, name: '', where: '',
    fields: [{ path: `${list}.id` }, { path: `${list}.user.email`, mask: { type: 'alias', group: 'user' } }, { path: `${list}.items[].sku` }],
    output: { format: 'csv', shape: 'flat', indent: '2' },
  };
  t = performance.now();
  const e = await exportTo(source, r.format, recipe, () => {}, { duplicates: false });
  const s = (ms: number) => (ms / 1000).toFixed(1) + ' 秒', mb = (n: number) => (n / 1048576).toFixed(0) + ' MB';
  console.log(`${file}：掃描 ${s(scanTime)}（峰值 ${mb(scanPeak)}）；匯出 ${e.records} 筆 ${s(performance.now() - t)}（峰值 ${mb(peak)}）`);
  // 不選 key：整份保留層級、加條件
  peak = 0;
  t = performance.now();
  await exportTo(source, r.format, { ...recipe, fields: [], where: `${list}.meta.active = true`, output: { format: 'json', shape: 'nested', indent: '2' } }, () => {}, { duplicates: false });
  console.log(`  整份保留層級：${s(performance.now() - t)}（峰值 ${mb(peak)}）`);
  clearInterval(timer);
}
