import type { ReactNode } from 'react';
import { language } from './settings.ts';

/** 中英文疊在同一格，寬度取較長的那個，所以切換語言時按鈕不會變長變短 */
export function Two({ zh, en, wrap }: { zh: ReactNode; en: ReactNode; wrap?: boolean }) {
  const lang = language();
  return <span className={wrap ? 'two wrap' : 'two'}><span className={lang === 'zh' ? '' : 'off'}>{zh}</span><span className={lang === 'en' ? '' : 'off'}>{en}</span></span>;
}
