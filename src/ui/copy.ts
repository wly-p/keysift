// 寫入剪貼簿。瀏覽器只允許「使用者剛按下」時寫入，所以要在按下的當下就開始，內容可以晚點才到。

/** 選取後複製；必須在按下的當下執行 */
function copySelected(text: string): boolean {
  const focused = document.activeElement as HTMLElement | null;
  const area = document.createElement('textarea');
  area.value = text;
  area.className = 'offscreen';
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* 當作沒有成功 */ }
  area.remove();
  focused?.focus();
  return ok;
}

/** 內容還在產生時先登記寫入（Safari 需要），不行再依序試其他方式。按下後要立刻呼叫，前面不可以有 await。 */
export async function copyLater(text: Promise<string>): Promise<void> {
  let first: Promise<void>;
  const blob = text.then((s) => new Blob([s], { type: 'text/plain' }));
  blob.catch(() => {});
  try {
    first = navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
  } catch (e) { first = Promise.reject(e); }
  first.catch(() => {}); // 先接住，內容產生失敗時才不會變成未處理的錯誤
  const ready = await text;
  try { await first; return; } catch { /* 往下試 */ }
  try { await navigator.clipboard.writeText(ready); return; } catch { /* 往下試 */ }
  if (!copySelected(ready)) throw new Error('copy');
}

/** 內容已經準備好，按下的當下直接複製 */
export async function copyNow(text: string): Promise<void> {
  if (!copySelected(text)) await navigator.clipboard.writeText(text);
}
