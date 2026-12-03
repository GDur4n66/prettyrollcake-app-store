const $ = (s, el = document) => el.querySelector(s);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let loggedIn = false;
let quote = null;
let pollTimer = null;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') {
    showLogin(loggedIn ? 'ログインが切れました。もう一度ログインしてください' : '');
    loggedIn = false;
    throw new Error('ログインしてください');
  }
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

// --- 表示の道具 ---
const sats = (msat, digits = 3) =>
  msat === null || msat === undefined ? '—' : `${(msat / 1000).toLocaleString('ja-JP', { maximumFractionDigits: digits })} sats`;
const when = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP') : '');
const short = (id) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : '');
const KIND = { bolt11: 'インボイス', offer: 'オファー（BOLT12）', bip353: 'BIP353 アドレス', lnurl: 'LNURL', external: 'ほかのアプリ' };
const STATUS = {
  pending: ['送金中…', 'warn'],
  complete: ['成功', 'ok'],
  failed: ['失敗', 'danger'],
  unknown: ['結果不明', 'warn'],
};
const ATTEMPT = { pending: ['送金中', 'warn'], success: ['成功', 'ok'], failed: ['失敗', 'danger'], abandoned: ['打ち切り', 'warn'] };
const LATER = { failed: 'あとで失敗として戻った', complete: 'あとで受取人に届いた' };

// BOLT4 のエラー名（xpay が返す名前）を日本語で
const FAILCODE = {
  temporary_channel_failure: '一時的に通せなかった（その先のチャネルの残高が足りない・相手がオフラインなど）',
  permanent_channel_failure: 'そのチャネルはもう使えない',
  channel_disabled: 'そのチャネルは止められている',
  unknown_next_peer: '次のノードへのチャネルが無い・つながっていない',
  temporary_node_failure: 'そのノードで一時的なエラー',
  permanent_node_failure: 'そのノードは使えない',
  required_node_feature_missing: 'そのノードに必要な機能が無い',
  required_channel_feature_missing: 'そのチャネルに必要な機能が無い',
  fee_insufficient: '手数料が足りない（ノードが手数料を変えた）',
  amount_below_minimum: '金額がチャネルの最小額より少ない',
  incorrect_cltv_expiry: 'CLTV が合わない',
  expiry_too_soon: '期限が近すぎる',
  expiry_too_far: '期限が遠すぎる',
  incorrect_or_unknown_payment_details: '受取人が受け付けなかった（金額違い・支払い済み・期限切れ・知らないインボイス）',
  final_incorrect_cltv_expiry: '受取人で CLTV が合わない',
  final_incorrect_htlc_amount: '受取人に届いた額が合わない',
  mpp_timeout: '受取人が分割払いの残りを待ちきれなかった',
  invalid_onion_version: 'onion を読めなかった',
  invalid_onion_hmac: 'onion を読めなかった',
  invalid_onion_key: 'onion を読めなかった',
  invalid_onion_payload: 'onion の中身が不正',
  invalid_onion_blinding: '隠された経路の onion が不正',
  local_error: '自分のノードで送り出せなかった',
};

function showLogin(msg = '') {
  $('#login').hidden = false;
  $('#app').hidden = true;
  $('#logout').hidden = true;
  $('#login-error').textContent = msg;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/login', { method: 'POST', body: { password: e.target.password.value } });
    e.target.reset();
    await start();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});
$('#logout').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  loggedIn = false;
  showLogin();
});

// --- 画面の切り替え（#send・#history・#p/12） ---
function route() {
  clearTimeout(pollTimer);
  const h = location.hash.slice(1) || 'send';
  const p = h.match(/^p\/(\d+)$/);
  const tab = p ? 'payment' : h === 'history' ? 'history' : 'send';
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${tab}`;
  for (const a of document.querySelectorAll('.tabs a')) a.classList.toggle('active', a.dataset.tab === (p ? 'history' : tab));
  if (tab === 'history') loadHistory();
  if (p) loadPayment(Number(p[1]));
}
window.addEventListener('hashchange', route);

async function start() {
  loggedIn = true;
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#logout').hidden = false;
  await refreshState();
  route();
}

async function refreshState() {
  try {
    const s = await api('/api/state');
    $('#global-error').textContent = '';
    const n = s.node;
    $('#node').textContent = `${n.alias || short(n.id)}（${n.version}${n.network !== 'bitcoin' ? ` / ${n.network}` : ''}）`;
    $('#balance').textContent = s.spendableMsat === null ? '' : `送れる額 ${sats(s.spendableMsat, 0)}`;
    const m = s.monitor ?? { enabled: false };
    const mb = $('#monitor');
    mb.className = `badge ${m.enabled ? (m.connected ? 'ok' : 'warn') : ''}`;
    mb.textContent = !m.enabled ? '' : m.connected ? 'ほかのアプリの送金も記録中' : 'ほかのアプリの送金を記録できていません';
    mb.title = m.enabled && !m.connected ? m.error || '' : '';
  } catch (e) {
    $('#global-error').textContent = e.message;
  }
}

// --- 送る ---
$('#input-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#input-error').textContent = '';
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    quote = await api('/api/prepare', { method: 'POST', body: { input: e.target.input.value } });
    showQuote();
  } catch (err) {
    $('#input-error').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

function showQuote() {
  const q = quote;
  const f = $('#pay-form');
  f.reset();
  $('#pay-error').textContent = '';
  const rows = [
    ['種類', KIND[q.kind] ?? q.kind],
    q.target && ['宛先', q.target],
    q.destination && ['受取人のノード', q.destination],
    q.description && ['説明', q.description],
    q.fixedAmount && ['金額', sats(q.amountMsat)],
    q.expiresAt && q.kind === 'bolt11' && ['期限', when(q.expiresAt)],
  ].filter(Boolean);
  $('#quote').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  $('#quote-warnings').innerHTML = q.warnings.map((w) => `<div class="notice warn">${esc(w)}</div>`).join('');
  $('#amount-label').hidden = q.fixedAmount;
  f.amountSat.required = !q.fixedAmount;
  $('#amount-hint').textContent = !q.fixedAmount && q.minMsat ? `${sats(q.minMsat)} 〜 ${sats(q.maxMsat)}` : '';
  $('#amount-hint').hidden = q.fixedAmount || !q.minMsat;
  $('#comment-label').hidden = !q.commentAllowed;
  f.comment.maxLength = q.commentAllowed || 0;
  $('#input-form').hidden = true;
  f.hidden = false;
  (q.fixedAmount ? $('#pay-button') : f.amountSat).focus();
}

$('#pay-cancel').addEventListener('click', () => {
  quote = null;
  $('#pay-form').hidden = true;
  $('#input-form').hidden = false;
});

$('#pay-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('#pay-error').textContent = '';
  $('#pay-button').disabled = true;
  try {
    const r = await api('/api/pay', {
      method: 'POST',
      body: {
        token: quote.token,
        amountSat: quote.fixedAmount ? null : f.amountSat.value,
        maxFeeSat: f.maxFeeSat.value || null,
        comment: f.comment.value,
      },
    });
    quote = null;
    f.hidden = true;
    $('#input-form').reset();
    $('#input-form').hidden = false;
    location.hash = `p/${r.id}`;
  } catch (err) {
    $('#pay-error').textContent = err.message;
    if (/期限が切れ/.test(err.message)) {
      f.hidden = true;
      $('#input-form').hidden = false;
      $('#input-error').textContent = err.message;
    }
  } finally {
    $('#pay-button').disabled = false;
  }
});

// --- 履歴 ---
async function loadHistory() {
  try {
    const { payments } = await api('/api/payments');
    $('#history').innerHTML = payments.length
      ? payments
          .map((p) => {
            const [label, cls] = STATUS[p.status] ?? [p.status, ''];
            return `<a class="card pay-row" href="#p/${p.id}">
              <div class="head"><span class="badge ${cls}">${esc(label)}</span>
                <strong>${esc(sats(p.amountMsat))}</strong>
                <span class="muted">${esc(when(p.createdAt))}</span>
                <span class="muted">試した経路 ${p.attempts}</span>
                ${p.feeMsat !== null ? `<span class="muted">手数料 ${esc(sats(p.feeMsat))}</span>` : ''}</div>
              <div class="sub">${p.kind === 'external' ? '<span class="badge">ほかのアプリ</span>' : ''}${esc(p.target || p.description || (p.kind === 'external' ? '' : KIND[p.kind]) || '')}</div>
              ${p.status === 'failed' && p.error ? `<div class="sub error">${esc(p.error)}</div>` : ''}
            </a>`;
          })
          .join('')
      : '<p class="empty">まだ送金していません</p>';
  } catch (e) {
    $('#history').innerHTML = `<p class="error">${esc(e.message)}</p>`;
  }
}

// --- 1 件の送金と経路 ---
async function loadPayment(id) {
  clearTimeout(pollTimer);
  let p;
  try {
    p = await api(`/api/payments/${id}`);
  } catch (e) {
    $('#payment').innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return;
  }
  if (location.hash !== `#p/${id}`) return;
  $('#payment').innerHTML = renderPayment(p);
  if (p.live || p.status === 'pending' || p.status === 'unknown') {
    pollTimer = setTimeout(() => loadPayment(id), p.live ? 1000 : 5000);
  } else {
    refreshState();
  }
}

function nodeName(p, id) {
  if (id === p.ownId) return '自分';
  const a = p.aliases[id];
  return a ? `${a}` : short(id);
}

function renderPayment(p) {
  const [label, cls] = STATUS[p.status] ?? [p.status, ''];
  const facts = [
    ['状態', `<span class="badge ${cls}">${esc(label)}</span>`],
    ['宛先', esc(p.kind === 'external' ? `ほかのアプリから払った送金${p.target ? `（${p.target}）` : ''}` : p.target || KIND[p.kind] || '')],
    p.kind === 'external' && p.bolt11 && ['インボイス', `<code>${esc(p.bolt11)}</code>`],
    p.destination && ['受取人', `${esc(nodeName(p, p.destination))} <code>${esc(p.destination)}</code>`],
    p.description && ['説明', esc(p.description)],
    p.comment && ['メモ', esc(p.comment)],
    ['金額', esc(sats(p.amountMsat))],
    p.feeMsat !== null && ['手数料', esc(sats(p.feeMsat))],
    p.amountSentMsat !== null && ['送った額（手数料込み）', esc(sats(p.amountSentMsat))],
    p.maxFeeMsat !== null && ['手数料の上限', esc(sats(p.maxFeeMsat))],
    ['始めた時刻', esc(when(p.createdAt))],
    p.finishedAt && ['終わった時刻', esc(when(p.finishedAt))],
    p.paymentHash && ['payment hash', `<code>${esc(p.paymentHash)}</code>`],
    p.preimage && ['preimage', `<code>${esc(p.preimage)}</code>`],
  ].filter(Boolean);
  const attempts = p.attempts.length
    ? p.attempts.map((a) => renderAttempt(p, a)).join('')
    : `<p class="empty">${p.live ? '経路を探しています…' : '経路の記録はありません'}</p>`;
  return `
    <div class="card">
      <h2 class="section-title">送金 #${p.id}</h2>
      ${p.error && p.status !== 'complete' ? `<div class="notice ${p.status === 'failed' ? 'danger' : 'warn'}">${esc(p.error)}</div>` : ''}
      ${p.warnings.map((w) => `<div class="notice warn">${esc(w)}</div>`).join('')}
      <dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
    </div>
    <h2 class="section">試した経路（${p.attempts.length}）</h2>
    ${attempts}
    <details class="card">
      <summary>${p.kind === 'external' ? 'CLN の通知' : 'xpay のログ'}（${p.log.length} 行）</summary>
      <pre class="log">${p.log.map((l) => `${esc(new Date(l.at).toLocaleTimeString('ja-JP'))} ${esc(l.level.padEnd(7))} ${esc(l.message)}`).join('\n')}</pre>
    </details>`;
}

function renderAttempt(p, a) {
  const [label, cls] = ATTEMPT[a.status] ?? [a.status, ''];
  // 失敗を返したノード。その先の区間で通らなかったことが多い
  const failNode = a.failAt === 'destination' ? a.nodes[a.nodes.length - 1] : a.failAt === 'local node' ? p.ownId : a.failAt;
  const why = a.failCode ? `${FAILCODE[a.failCode] ?? ''}` : '';
  const steps = [];
  const hops = a.hops ?? a.nodes.map((to, i) => ({ from: i === 0 ? p.ownId : a.nodes[i - 1], to, scid: null }));
  hops.forEach((h, i) => {
    const isFail = a.status === 'failed' && failNode === h.from;
    steps.push(`<li class="node${isFail ? ' fail' : ''}">
      <span class="dot"></span><span class="name">${esc(nodeName(p, h.from))}</span>
      ${h.from !== p.ownId ? `<code class="id">${esc(short(h.from))}</code>` : ''}
      ${i > 0 && h.feeMsat !== undefined ? `<span class="muted">手数料 ${esc(sats(h.feeMsat))}</span>` : ''}
      ${isFail ? `<span class="fail-mark">ここで失敗: ${esc(a.failCode)}</span>` : ''}
    </li>`);
    steps.push(`<li class="edge${isFail ? ' fail' : ''}"><span class="line"></span>
      ${h.scid ? `<code>${esc(h.scid)}</code>` : ''}
      ${h.amountOutMsat !== undefined ? `<span class="muted">${esc(sats(h.amountOutMsat))}</span>` : ''}
    </li>`);
  });
  const last = a.nodes[a.nodes.length - 1];
  const lastFail = a.status === 'failed' && failNode === last;
  steps.push(`<li class="node${lastFail ? ' fail' : ''}${a.status === 'success' ? ' ok' : ''}">
    <span class="dot"></span><span class="name">${esc(nodeName(p, last))}</span><code class="id">${esc(short(last))}</code>
    <span class="muted">受取人</span>${lastFail ? `<span class="fail-mark">ここで失敗: ${esc(a.failCode)}</span>` : ''}</li>`);
  const fee = a.hops ? a.hops.reduce((s, h) => s + (h.feeMsat ?? 0), 0) : null;
  return `<div class="card attempt ${a.status}">
    <div class="head"><strong>#${a.n}</strong><span class="badge ${cls}">${esc(label)}</span>
      ${a.amountMsat !== null ? `<span>${esc(sats(a.amountMsat))}</span>` : ''}
      ${fee !== null ? `<span class="muted">経路の手数料 ${esc(sats(fee))}</span>` : ''}
      <span class="muted">${a.nodes.length} ホップ</span>
      ${a.probabilityPpm !== null ? `<span class="muted">見込み ${(a.probabilityPpm / 10000).toFixed(0)}%</span>` : ''}
    </div>
    ${a.status === 'abandoned' ? `<p class="why muted">xpay が送金をあきらめた時点で、この経路はまだ結果が出ていませんでした${a.laterStatus ? `（CLN の記録では${esc(LATER[a.laterStatus] ?? a.laterStatus)}）` : '（CLN の記録で確かめています）'}。どのノードで止まったかは分かりません。</p>` : ''}
    ${a.status === 'failed' ? `<p class="why">${esc(a.failAt === 'destination' ? '受取人' : nodeName(p, failNode) || '')} が返したエラー: <code>${esc(a.failCode ?? '')}</code> ${esc(why)}</p>` : ''}
    <ol class="route">${steps.join('')}</ol>
    ${a.notes.length ? `<ul class="notes">${a.notes.map((n) => `<li>${esc(n.code ? `${n.code}（${n.scid}）: ${n.text}` : n.text)}</li>`).join('')}</ul>` : ''}
  </div>`;
}

// --- 最初 ---
api('/api/state')
  .then(() => start())
  .catch(() => {
    if (!loggedIn) showLogin();
  });
