// 公開側の紹介ページ（日本語・英語）
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const T = {
  ja: {
    how: 'Nostr アプリのリレー設定に、このアドレスを追加してください。',
    who: '書き込める人',
    mode: { open: '誰でも', members: '登録された人だけ', owner: '運営者だけ' },
    read: '読める人', all: '誰でも', keep: '保存期間', days: (n) => `${n} 日`, forever: '期限なし（容量の範囲で）', contact: '連絡先', npub: '運営者',
    note: '投稿は公開され、誰でも読んだり写したりできます。運営者の判断で投稿を消したり、書き込みを断ったりすることがあります。',
  },
  en: {
    how: 'Add this address to the relay settings of your Nostr app.',
    who: 'Who can write',
    mode: { open: 'Anyone', members: 'Registered users only', owner: 'The operator only' },
    read: 'Who can read', all: 'Anyone', keep: 'Posts are kept for', days: (n) => `${n} days`, forever: 'No time limit (while space lasts)', contact: 'Contact', npub: 'Operator',
    note: 'Posts are public: anyone can read and copy them. The operator may remove posts or refuse new ones.',
  },
};

export function renderLanding({ settings: s, address, npub, lang }) {
  const t = T[lang];
  const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(s.name)}</title><link rel="stylesheet" href="/style.css"></head>
<body><main>
${s.icon ? `<img src="${esc(s.icon)}" alt="" width="72" height="72" referrerpolicy="no-referrer">` : ''}
<h1>${esc(s.name)}</h1>
${s.description ? `<p class="desc">${esc(s.description)}</p>` : ''}
<p>${t.how}</p><p class="addr">${esc(address)}</p>
<dl>${row(t.who, t.mode[s.mode])}${row(t.read, t.all)}${row(t.keep, s.retentionDays ? t.days(s.retentionDays) : t.forever)}${s.contact ? row(t.contact, esc(s.contact)) : ''}${npub ? row(t.npub, `<span class="mono">${esc(npub)}</span>`) : ''}</dl>
<p class="note">${t.note}</p>
</main></body></html>`;
}

export const LANDING_CSS = `:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#1d2228;--muted:#69727d;--line:#dde1e6}
@media(prefers-color-scheme:dark){:root{--bg:#15181c;--card:#1e2227;--text:#e6e8eb;--muted:#9aa3ad;--line:#333a42}}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.7 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
main{max-width:560px;margin:8vh auto;padding:28px;background:var(--card);border:1px solid var(--line);border-radius:14px;overflow-wrap:anywhere}
@media(max-width:600px){main{margin:16px}}
img{border-radius:14px;object-fit:cover}h1{margin:8px 0;font-size:26px}.desc{white-space:pre-wrap}
.addr{font:600 18px ui-monospace,Menlo,monospace;padding:12px;border:1px solid var(--line);border-radius:8px;user-select:all}
dl{display:grid;grid-template-columns:max-content 1fr;gap:6px 18px}dt{color:var(--muted)}dd{margin:0;min-width:0}
.mono{font:13px ui-monospace,Menlo,monospace}.note{color:var(--muted);font-size:14px}`;
