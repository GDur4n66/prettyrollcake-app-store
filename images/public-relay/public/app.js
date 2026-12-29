const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

/** 要素を作る。文字はすべて textContent に入る（投稿の中身を HTML として読まない） */
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k.startsWith('on') ? e.addEventListener(k.slice(2), v) : (e[k] = v);
  e.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return e;
}

let toastTimer;
function toast(text, bad = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = bad ? 'bad' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 6000 : 2500);
}

async function api(path, data) {
  const r = await fetch(`/api/${path}`, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(j?.error ?? `つながりません（${r.status}）。画面を読み直してください`);
  return j;
}

/** ボタンの操作。動いている間は押せなくし、失敗は知らせる */
async function act(button, fn) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function copy(text) {
  // Umbrel は http で開かれることが多く、navigator.clipboard が使えない
  const t = h('textarea', { value: text });
  document.body.append(t);
  t.select();
  const ok = document.execCommand('copy');
  t.remove();
  toast(ok ? 'コピーしました' : 'コピーできませんでした', !ok);
}

const num = (n) => (Number.isFinite(n) ? n.toLocaleString('ja-JP') : '—');
const size = (b) => (!Number.isFinite(b) ? '—' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const time = (sec) => new Date(sec * 1000).toLocaleString('ja-JP');
const short = (s) => `${s.slice(0, 12)}…${s.slice(-6)}`;

// --- ようす ---
async function loadStatus() {
  const s = await api('status');
  const st = s.stats;
  $('#state').replaceChildren(h('span', { className: `badge ${s.running && !st?.full ? 'ok' : 'danger'}`, textContent: !s.running ? '停止中' : st?.full ? '受け付け停止中' : '動作中' }));
  const alerts = [];
  if (!s.running) alerts.push(h('div', { className: 'notice danger', textContent: 'リレー本体（strfry）が動いていません。自動で起動し直しています。続くときはアプリのログを見てください。' }));
  if (st?.full) alerts.push(h('div', { className: 'notice danger', textContent: `新しい投稿を断っています: ${st.full}。「リレー情報と保存」で上限を上げるか、残す日数を短くしてください。` }));
  if (s.ipSource === 'direct' && s.top.some((t) => t.shared && t.ip !== 'Tor' && t.count >= 5)) alerts.push(h('div', { className: 'notice warn', textContent: '多くの接続が同じ内側のアドレスから来ています。Caddy や Cloudflare Tunnel を通しているなら、「公開のしかた」で接続元の見分け方を合わせてください。' }));
  $('#alerts').replaceChildren(...alerts);
  const today = s.daily[0]?.day === new Date().toISOString().slice(0, 10) ? s.daily[0] : null;
  $('#tiles').replaceChildren(...[
    [num(s.connections), 'いまの接続'], [num(st?.events), '保存している投稿'],
    [num(today?.accepted ?? 0), '今日受け付けた'], [num(today?.rejected ?? 0), '今日断った'],
  ].map(([b, t]) => h('div', { className: 'tile' }, h('b', {}, b), h('span', {}, t))));
  if (st) {
    $('#usage').value = Math.min(1, st.usedBytes / st.maxBytes);
    $('#usage-text').textContent = `${size(st.usedBytes)} ／ 上限 ${size(st.maxBytes)}　・　ファイルの大きさ ${size(st.fileBytes)}（消した分の空きは次の投稿に使われます）　・　ディスクの空き ${size(st.diskFree)}`;
  }
  $('#conns').replaceChildren(s.top.length
    ? h('table', {}, s.top.map((t) => h('tr', {}, h('td', {}, t.ip, t.shared && t.ip !== 'Tor' ? '（内側のアドレス）' : ''), h('td', { className: 'num' }, num(t.count)))))
    : h('p', { className: 'empty' }, '接続はありません'));
  if (s.refused.banned || s.refused.tooMany) $('#conns').append(h('p', { className: 'hint' }, `起動してから断った接続: ブロック ${num(s.refused.banned)}・多すぎ ${num(s.refused.tooMany)}`));
  $('#daily').replaceChildren(s.daily.length
    ? h('table', {}, h('tr', {}, h('th', {}, '日（UTC）'), h('th', { className: 'num' }, '受け付けた'), h('th', { className: 'num' }, '断った')), s.daily.map((d) => h('tr', {}, h('td', {}, d.day), h('td', { className: 'num' }, num(d.accepted)), h('td', { className: 'num' }, num(d.rejected)))))
    : h('p', { className: 'empty' }, 'まだ投稿はありません'));
}

// --- 投稿 ---
let listName = 'accepted';
let searching = null;

function eventView(e, saved) {
  const reload = () => (searching ? runSearch(searching) : loadEvents());
  const button = (label, fn, danger) => h('button', { type: 'button', className: danger ? 'danger' : '', onclick: (ev) => act(ev.target, fn) }, label);
  return h('div', { className: 'event' },
    h('div', { className: 'meta' }, h('span', { className: 'badge' }, `kind ${e.kind}`), h('span', { className: 'mono', title: e.npub }, short(e.npub)), h('span', {}, time(e.at ?? e.createdAt)), e.ip ? h('span', {}, e.ip) : null, e.reason ? h('span', { className: 'badge danger' }, e.reason) : null),
    h('div', { className: 'text' }, e.content || '（本文なし）'),
    h('div', { className: 'actions' },
      saved && button('この投稿を消す', async () => {
        if (!confirm('この投稿を消します。同じ投稿はもう受け付けません。')) return;
        await api('events/delete', { id: e.id });
        toast('消しました');
        await reload();
      }, true),
      button('この人をブロック', async () => {
        if (!confirm(`${short(e.npub)} の書き込みを断ります。保存した投稿は残ります。`)) return;
        await api('bans/add', { type: 'pubkey', value: e.npub, note: e.content.slice(0, 40) });
        toast('ブロックしました');
      }),
      saved && button('ブロックして投稿を全部消す', async () => {
        if (!confirm(`${short(e.npub)} をブロックし、このリレーにある投稿を全部消します。元に戻せません。`)) return;
        await api('authors/purge', { npub: e.npub, note: e.content.slice(0, 40) });
        toast('ブロックして消しました');
        await reload();
      }, true),
      e.banIp && button('IP をブロック', async () => {
        if (!confirm(`${e.banIp} からの接続を断ります。`)) return;
        await api('bans/add', { type: 'ip', value: e.banIp, note: `${short(e.npub)} の投稿元` });
        toast('ブロックしました');
      }),
      button('npub をコピー', async () => copy(e.npub))));
}

const showEvents = (list, saved, empty) => $('#event-list').replaceChildren(...(list.length ? list.map((e) => eventView(e, saved)) : [h('p', { className: 'empty' }, empty)]));

async function loadEvents() {
  const r = await api('recent');
  showEvents(r[listName], listName === 'accepted', '起動してからの投稿はまだありません');
}
async function runSearch(q) {
  const r = await api('search', { q });
  searching = q;
  showEvents(r.events, true, '見つかりません');
  $('#event-kind').hidden = $('#event-hint').hidden = true;
  $('#search-clear').hidden = false;
}
$('#search').addEventListener('submit', (ev) => {
  ev.preventDefault();
  act(ev.submitter, () => runSearch(ev.target.q.value));
});
$('#search-clear').addEventListener('click', (ev) => act(ev.target, async () => {
  searching = null;
  $('#search').reset();
  $('#event-kind').hidden = $('#event-hint').hidden = false;
  $('#search-clear').hidden = true;
  await loadEvents();
}));
$('#event-kind').addEventListener('click', (ev) => {
  if (!ev.target.dataset.list) return;
  listName = ev.target.dataset.list;
  for (const b of $$('#event-kind button')) b.classList.toggle('active', b === ev.target);
  act(null, loadEvents);
});

// --- 設定 ---
function fill(form, s) {
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'radio') el.checked = s[el.name] === el.value;
    else el.value = el.name === 'words' ? s.words.join('\n') : s[el.name];
  }
}
function read(form) {
  const o = Object.fromEntries(new FormData(form));
  if ('words' in o) o.words = o.words.split('\n');
  return o;
}

const removeButton = (label, path, body) => h('button', { type: 'button', onclick: (ev) => act(ev.target, async () => showSettings(await api(path, body))) }, label);

function showSettings(d, forms = []) {
  $('#relay-name').textContent = d.settings.name;
  for (const f of forms) fill(f, d.settings);
  $('#members').replaceChildren(...(d.members.length
    ? d.members.map((m) => h('div', { className: 'item' }, h('span', { className: 'grow' }, h('span', { className: 'mono' }, m.npub), m.note ? ` ${m.note}` : ''), removeButton('外す', 'members/delete', { npub: m.npub })))
    : [h('p', { className: 'empty' }, 'まだいません')]));
  $('#bans').replaceChildren(...(d.bans.length
    ? d.bans.map((b) => h('div', { className: 'item' }, h('span', { className: 'grow' }, h('span', { className: 'mono' }, b.value), b.note ? ` ${b.note}` : ''), removeButton('解除', 'bans/delete', { type: b.type, value: b.value })))
    : [h('p', { className: 'empty' }, 'ブロックはありません')]));

  const p = d.publish;
  const lan = p.lanUrl || `ws://${location.hostname}:${p.port}`;
  const rows = [['公開', d.settings.url], ['家の中・Tailscale', lan], ['Tor', p.onion && `ws://${p.onion}`]].filter(([, v]) => v);
  $('#addresses').replaceChildren(...rows.map(([k, v]) => h('div', { className: 'addr' }, h('span', { className: 'badge' }, k), h('span', { className: 'mono' }, v), h('button', { type: 'button', onclick: () => copy(v) }, 'コピー'))));
  const port = new URL(lan.replace(/^ws/, 'http')).port || '80';
  $('#caddy').textContent = `relay.example.com {\n    reverse_proxy <Umbrel の Tailscale の IP>:${port}\n}`;
  $('#cloudflared').textContent = `http://${p.container ? `${p.container}:${p.port}` : `<この機械の IP>:${port}`}`;
  $('#tor').textContent = p.onion
    ? `Tor に対応した Nostr アプリから ws://${p.onion} でつなげます。設定は要りません。`
    : 'Umbrel の設定で「Remote Tor access」をオンにし、このアプリを再起動すると、ここに onion アドレスが出ます（最初は 2 回の再起動が要ることがあります）。';
}

for (const f of $$('form[data-settings]')) f.addEventListener('submit', (ev) => {
  ev.preventDefault();
  act(ev.submitter, async () => {
    showSettings(await api('settings', read(f)), [f]);
    toast('保存しました');
  });
});
$('#member-add').addEventListener('submit', (ev) => {
  ev.preventDefault();
  act(ev.submitter, async () => {
    showSettings(await api('members/add', read(ev.target)));
    ev.target.reset();
  });
});
$('#ban-add').addEventListener('submit', (ev) => {
  ev.preventDefault();
  act(ev.submitter, async () => {
    const d = read(ev.target);
    const type = /^(\d+\.){3}\d+$|:.*:/.test(d.value.trim()) ? 'ip' : 'pubkey';
    showSettings(await api('bans/add', { ...d, type }));
    ev.target.reset();
  });
});

// --- タブ ---
const load = {
  status: loadStatus,
  events: () => (searching ? null : loadEvents()),
  blocks: async () => showSettings(await api('settings')),
};
function show() {
  const id = $$('main > section').some((s) => `#${s.id}` === location.hash) ? location.hash.slice(1) : 'status';
  for (const s of $$('main > section')) s.hidden = s.id !== id;
  for (const a of $$('.tabs a')) a.classList.toggle('active', a.hash === `#${id}`);
  if (load[id]) act(null, load[id]);
}
window.addEventListener('hashchange', show);
act(null, async () => showSettings(await api('settings'), $$('form[data-settings]')));
show();
if (location.hash && location.hash !== '#status') act(null, loadStatus);
setInterval(() => {
  if (!document.hidden) loadStatus().catch(() => $('#state').replaceChildren(h('span', { className: 'badge danger' }, 'つながりません')));
}, 10_000);
