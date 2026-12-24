import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 安全標頭（含 CSP）只寫在 public/_headers：線上由 Cloudflare 讀取，本機 preview 也用同一份。
// 用回應標頭設定，Worker 也會受到限制。dev 模式需要熱更新連線，所以不套用。
const headers = Object.fromEntries(
  readFileSync(new URL('./public/_headers', import.meta.url), 'utf8').split('\n')
    .map((line) => /^\s+([\w-]+):\s*(.+)$/.exec(line)).filter((m) => m !== null).map((m) => [m[1]!, m[2]!]),
);

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  define: { __VERSION__: JSON.stringify(version) },
  plugins: [react()],
  worker: { format: 'es' },
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1', headers },
});
