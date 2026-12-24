// 在畫面出現之前套用使用者選過的深淺色，避免閃一下。CSP 不允許寫在 HTML 裡。
try {
  const theme = localStorage.getItem('keysift.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch { /* 不能使用 localStorage 時就跟著系統 */ }
