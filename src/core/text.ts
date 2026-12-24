/** 要給使用者看的文字，中英文一起帶著走，切換語言時才能立刻換掉 */
export interface Text { zh: string; en: string }
export const both = (zh: string, en: string): Text => ({ zh, en });

export class TextError extends Error {
  text: Text;
  constructor(zh: string, en: string) { super(zh); this.text = { zh, en }; }
}
/** 不是我們自己丟出的錯誤沒有翻譯，照原文顯示 */
export function textOf(e: unknown): Text {
  if (e instanceof TextError) return e.text;
  const m = e instanceof Error ? e.message : String(e);
  return both(m, m);
}
