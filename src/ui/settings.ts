// 語言與深淺色。只有這兩項會存在瀏覽器裡，檔案內容不會。
import type { Text } from '../core/text.ts';

export type Lang = 'zh' | 'en';
export type Theme = 'light' | 'dark';

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const save = (k: string, v: string | null) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* 存不了就只在這次有效 */ } };
const root = document.documentElement;

const chosen = read('keysift.lang');
let lang: Lang = chosen === 'zh' || chosen === 'en' ? chosen : /^zh/i.test(navigator.language) ? 'zh' : 'en';
const mark = () => { root.lang = lang === 'zh' ? 'zh-Hant' : 'en'; };
mark();

export const language = () => lang;
/** 呼叫的元件要自己重畫 */
export function setLanguage(next: Lang) { lang = next; save('keysift.lang', next); mark(); }
export const t = (zh: string, en: string) => (lang === 'zh' ? zh : en);
export const say = (x: Text | string) => (typeof x === 'string' ? x : x[lang]);

/** 窄螢幕一次只顯示一邊；寬度要和 style.css 的 @media 一致 */
export const narrow = matchMedia('(max-width: 999px)');
/** 用手指操作的裝置 */
export const touch = matchMedia('(pointer: coarse)');

export const systemDark = matchMedia('(prefers-color-scheme: dark)');
const system = (): Theme => (systemDark.matches ? 'dark' : 'light');
export const theme = (): Theme => (root.dataset.theme as Theme | undefined) ?? system();
/** 選回和系統一樣時就不記，之後繼續跟著系統 */
export function setTheme(next: Theme) {
  const same = next === system();
  if (same) delete root.dataset.theme; else root.dataset.theme = next;
  save('keysift.theme', same ? null : next);
}
