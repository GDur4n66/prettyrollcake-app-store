// 前回のテーマ色を、画面を描く前に当てる（一瞬だけ別の色が出ないように）。正しい色は app.js がサーバに聞いて直す
try {
  const t = localStorage.getItem('mm-theme');
  if (t && /^[a-z]+$/.test(t)) document.documentElement.dataset.theme = t;
} catch { /* localStorage が使えないときは既定の色 */ }
