// 用法：npm run generate -- 10 100 500 [--jsonl]。全部是虛構資料。
import { createWriteStream, mkdirSync } from 'node:fs';
import { once } from 'node:events';

const args = process.argv.slice(2);
const jsonl = args.includes('--jsonl');
const sizes = args.filter((a) => /^\d+$/.test(a)).map(Number);
const dir = new URL('./generated/', import.meta.url);
mkdirSync(dir, { recursive: true });

const order = (i: number) =>
  `{"id":${10n ** 18n + BigInt(i)},"user":{"email":"user${i % 5000}@example.com","phone":"09${String(i % 1e8).padStart(8, '0')}"},` +
  `"items":[{"sku":"A${i % 97}","price":${i % 500}.10},{"sku":"B${i % 89}","price":20}],` +
  `"meta":{"source":"web","tags":["新客","促銷"],"active":${i % 2 === 0}}${i % 3 ? `,"note":"請按門鈴 \\"${i}\\""` : ''}}`;

for (const mb of sizes.length ? sizes : [10, 100, 500]) {
  const file = new URL(`${mb}mb.${jsonl ? 'jsonl' : 'json'}`, dir);
  const out = createWriteStream(file);
  let size = 0, i = 0;
  if (!jsonl) out.write('{"meta":{"source":"generator"},"orders":[\n');
  while (size < mb * 1e6) {
    let block = '';
    for (let n = 0; n < 2000; n++, i++) block += (i ? (jsonl ? '\n' : ',\n') : '') + order(i);
    size += Buffer.byteLength(block);
    if (!out.write(block)) await once(out, 'drain');
  }
  out.end(jsonl ? '\n' : '\n]}\n');
  await once(out, 'finish');
  console.log(file.pathname, `${(size / 1e6).toFixed(0)} MB`, `${i} 筆`);
}
