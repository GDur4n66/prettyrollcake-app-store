// 宛先の確認（prepare）と送金（pay）
import { randomBytes, createHash } from 'node:crypto';
import { classify, InputError, metadataHash } from './resolve.js';
import { createTrace } from './trace.js';

const QUOTE_TTL_MS = 10 * 60 * 1000;
const NET_PREFIX = { bitcoin: 'bc', testnet: 'tb', testnet4: 'tb', signet: 'tbs', regtest: 'bcrt' };

const sha256hex = (hex) => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

/** "1234"・"1234.567" sat → msat。読めなければ null */
export function satToMsat(v) {
  const s = String(v ?? '').trim().replace(/[,_\s]/g, '');
  if (!s) return null;
  const m = s.match(/^(\d{1,15})(?:\.(\d{1,3}))?$/);
  if (!m) throw new InputError('金額は sats の数で入れてください（小数は 3 桁まで）');
  return Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
}

const fmtSat = (msat) => `${(msat / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 })} sats`;

export function createPayments({ cln, db, lnurl, log = console }) {
  const quotes = new Map(); // token → 確認済みの宛先
  const live = new Map(); // 送金中の id → trace
  let nodeInfo = null;

  async function info() {
    if (!nodeInfo) nodeInfo = await cln.getInfo();
    return nodeInfo;
  }

  function sweepQuotes() {
    const now = Date.now();
    for (const [k, q] of quotes) if (q.quoteExpiresAt < now) quotes.delete(k);
  }

  /** CLN の decode の結果から BOLT11 を確かめる */
  async function checkBolt11(d, raw) {
    if (d.type !== 'bolt11 invoice' || d.valid === false) throw new InputError('インボイスを読めません');
    const net = (await info()).network;
    if (NET_PREFIX[net] && d.currency && d.currency !== NET_PREFIX[net]) {
      throw new InputError(`別のネットワークのインボイスです（インボイス: ${d.currency}、このノード: ${net}）`);
    }
    const exp = Number(d.created_at ?? 0) + Number(d.expiry ?? 3600);
    if (exp && exp * 1000 < Date.now()) throw new InputError(`期限切れのインボイスです（${new Date(exp * 1000).toLocaleString('ja-JP')} まで）`);
    if (d.payee && d.payee === (await info()).id) throw new InputError('このノード自身のインボイスです');
    return {
      bolt11: raw,
      destination: d.payee ?? null,
      description: d.description ?? null,
      descriptionHash: d.description_hash ?? null,
      paymentHash: d.payment_hash ?? null,
      amountMsat: d.amount_msat === undefined ? null : Number(d.amount_msat),
      expiresAt: exp ? new Date(exp * 1000).toISOString() : null,
    };
  }

  function offerView(d) {
    if (d.type !== 'bolt12 offer' || d.valid === false) throw new InputError('オファーを読めません');
    if (d.offer_currency && d.offer_currency !== 'BTC') {
      throw new InputError(`ビットコイン以外の通貨（${d.offer_currency}）で金額が決まったオファーには対応していません`);
    }
    if (d.offer_absolute_expiry && d.offer_absolute_expiry * 1000 < Date.now()) throw new InputError('期限切れのオファーです');
    return {
      destination: d.offer_issuer_id ?? null,
      description: [d.offer_description, d.offer_issuer && `（${d.offer_issuer}）`].filter(Boolean).join(' ') || null,
      amountMsat: d.offer_amount_msat === undefined ? null : Number(d.offer_amount_msat),
    };
  }

  /** 宛先を読んで、払う前に画面に見せる内容を作る */
  async function prepare(input) {
    sweepQuotes();
    const c = classify(input);
    const warnings = [];
    let q;
    if (c.kind === 'bolt11') {
      const b = await checkBolt11(await cln.decode(c.value), c.value);
      q = { kind: 'bolt11', target: null, ...b, fixedAmount: b.amountMsat !== null };
    } else if (c.kind === 'offer') {
      const o = offerView(await cln.decode(c.value));
      q = { kind: 'offer', target: null, offer: c.value, ...o, fixedAmount: o.amountMsat !== null, payerNote: true };
    } else if (c.kind === 'address') {
      // まず BIP353。無ければ（DNS に無い・この CLN に fetchbip353 が無い）LNURL のライトニングアドレス
      let bipErr = null;
      try {
        const r = await cln.fetchBip353(c.value);
        const offer = (r.instructions ?? []).map((i) => i.offer).find(Boolean);
        if (!offer) throw new Error('オファーが入っていません');
        const o = offerView(await cln.decode(offer));
        q = { kind: 'bip353', target: `₿${c.value}`, address: c.value, offer, ...o, fixedAmount: o.amountMsat !== null, payerNote: true };
      } catch (e) {
        bipErr = /unknown command/i.test(e.message) ? 'この CLN は BIP353 を引けません（v25.09 以降が必要）' : e.message;
      }
      if (!q) {
        try {
          const l = await lnurl.payRequest(`https://${c.domain}/.well-known/lnurlp/${encodeURIComponent(c.user)}`);
          q = lnurlQuote(l, c.value);
          if (bipErr) warnings.push(`BIP353 では見つからなかったので、LNURL のライトニングアドレスとして払います（BIP353: ${bipErr}）`);
        } catch (e) {
          throw new InputError(`${c.value} を引けませんでした。BIP353: ${bipErr}／LNURL: ${e.message}`);
        }
      }
    } else {
      q = lnurlQuote(await lnurl.payRequest(c.url), null);
    }
    const token = randomBytes(18).toString('base64url');
    quotes.set(token, { ...q, input: String(input).trim(), warnings, quoteExpiresAt: Date.now() + QUOTE_TTL_MS });
    return { token, ...publicQuote(quotes.get(token)) };
  }

  function lnurlQuote(l, address) {
    const fixed = l.minSendableMsat === l.maxSendableMsat;
    return {
      kind: 'lnurl',
      target: address ?? l.identifier ?? l.host,
      lnurl: l,
      destination: null,
      description: l.description || null,
      amountMsat: fixed ? l.minSendableMsat : null,
      fixedAmount: fixed,
      minMsat: l.minSendableMsat,
      maxMsat: l.maxSendableMsat,
      commentAllowed: l.commentAllowed,
    };
  }

  const publicQuote = (q) => ({
    kind: q.kind,
    target: q.target,
    destination: q.destination,
    description: q.description,
    amountMsat: q.amountMsat,
    fixedAmount: q.fixedAmount,
    minMsat: q.minMsat ?? null,
    maxMsat: q.maxMsat ?? null,
    commentAllowed: q.commentAllowed ?? (q.payerNote ? 100 : 0),
    paymentHash: q.paymentHash ?? null,
    expiresAt: q.expiresAt ?? null,
    warnings: q.warnings ?? [],
  });

  /** 払う。記録を作ってすぐ id を返し、送金は裏で進める */
  async function pay({ token, amountMsat = null, maxFeeMsat = null, comment = '' }) {
    sweepQuotes();
    const q = quotes.get(String(token ?? ''));
    if (!q) throw new InputError('確認の期限が切れました。もう一度宛先を読み込んでください');
    quotes.delete(String(token)); // 二重に払わない

    let amount = q.fixedAmount ? q.amountMsat : amountMsat;
    if (!amount || amount < 1) throw new InputError('金額を入れてください');
    if (q.kind === 'lnurl' && !q.fixedAmount && (amount < q.minMsat || amount > q.maxMsat)) {
      throw new InputError(`金額は ${fmtSat(q.minMsat)} 〜 ${fmtSat(q.maxMsat)} の間で入れてください`);
    }
    if (maxFeeMsat !== null && maxFeeMsat < 0) throw new InputError('手数料の上限が不正です');
    comment = String(comment ?? '').trim().slice(0, Math.max(0, q.commentAllowed ?? (q.payerNote ? 100 : 0)));

    const id = db.insert({
      created_at: new Date().toISOString(),
      status: 'pending',
      input: q.input,
      kind: q.kind,
      target: q.target,
      destination: q.destination,
      description: q.description,
      comment: comment || null,
      amount_msat: amount,
      max_fee_msat: maxFeeMsat,
      payment_hash: q.paymentHash ?? null,
      bolt11: q.bolt11 ?? null,
      warnings: [...q.warnings],
    });
    const trace = createTrace();
    live.set(id, trace);
    run(id, q, amount, maxFeeMsat, comment, trace)
      .catch((e) => log.error(`送金 #${id} の処理で例外:`, e))
      .finally(() => live.delete(id));
    return { id };
  }

  async function run(id, q, amount, maxFeeMsat, comment, trace) {
    const warnings = [...q.warnings];
    const params = { retry_for: 60 };
    if (maxFeeMsat !== null) params.maxfee = maxFeeMsat;

    try {
      if (q.kind === 'lnurl') {
        const inv = await lnurl.fetchInvoice(q.lnurl, amount, comment);
        const b = await checkBolt11(await cln.decode(inv.pr), inv.pr);
        if (b.amountMsat !== amount) {
          throw new InputError(`受け取ったインボイスの金額が違います（頼んだ額 ${fmtSat(amount)}、インボイス ${b.amountMsat === null ? '金額なし' : fmtSat(b.amountMsat)}）。払いませんでした`);
        }
        if (b.descriptionHash && b.descriptionHash !== metadataHash(q.lnurl.metadata)) {
          warnings.push('インボイスの description_hash が LNURL のメタデータと一致しません（LUD-06 違反。払いは続けました）');
        }
        db.update(id, { bolt11: inv.pr, payment_hash: b.paymentHash, destination: b.destination, warnings });
        params.invstring = inv.pr;
      } else if (q.kind === 'bolt11') {
        params.invstring = q.bolt11;
        if (!q.fixedAmount) params.amount_msat = amount;
      } else {
        // オファー・BIP353。先にインボイスを取って payment hash を決めてから xpay に渡す
        // （ほかのアプリの送金を通知で記録するとき、自分の送金と見分けるため）。
        // BIP353 は名前も渡す（どこで引いたオファーかをインボイス要求に入れる、v25.02〜）
        const fi = await cln.call(
          'fetchinvoice',
          {
            offer: q.offer,
            ...(q.fixedAmount ? {} : { amount_msat: amount }),
            ...(comment ? { payer_note: comment } : {}),
            ...(q.kind === 'bip353' ? { bip353: q.address } : {}),
          },
          { timeoutMs: 120000 },
        );
        const d = await cln.decode(fi.invoice);
        if (d.type !== 'bolt12 invoice' || d.valid === false) throw new InputError('オファーの相手から読めないインボイスが返りました');
        if (Number(d.invoice_amount_msat) !== amount) {
          throw new InputError(`受け取ったインボイスの金額が違います（頼んだ額 ${fmtSat(amount)}、インボイス ${fmtSat(Number(d.invoice_amount_msat))}）。払いませんでした`);
        }
        db.update(id, { bolt11: fi.invoice, payment_hash: d.invoice_payment_hash, destination: d.invoice_node_id ?? q.destination });
        params.invstring = fi.invoice;
      }
    } catch (e) {
      db.update(id, { status: 'failed', finished_at: new Date().toISOString(), error: e.message, warnings });
      return;
    }

    let flushTimer = null;
    const flush = () => {
      flushTimer = null;
      db.update(id, { trace: trace.state });
    };
    let result;
    try {
      result = await cln.xpay(params, (m) => {
        trace.push(m);
        flushTimer ??= setTimeout(flush, 500);
      });
    } catch (e) {
      clearTimeout(flushTimer);
      const lost = e.status === 502 || e.status === 504; // 途中で切れた。CLN では送金が続いているかもしれない
      trace.close();
      db.update(id, {
        status: lost ? 'unknown' : 'failed',
        finished_at: lost ? null : new Date().toISOString(),
        error: lost ? `${e.message}（送金の結果を CLN に確かめます）` : e.message,
        trace: trace.state,
      });
      if (lost) setTimeout(() => reconcile(id).catch(() => {}), 5000);
      else if (trace.state.attempts.some((a) => a.status === 'abandoned')) setTimeout(() => settleParts(id).catch(() => {}), 90_000);
      return;
    }
    clearTimeout(flushTimer);
    trace.close();
    const sent = Number(result.amount_sent_msat ?? 0);
    const got = Number(result.amount_msat ?? amount);
    db.update(id, {
      status: 'complete',
      finished_at: new Date().toISOString(),
      preimage: result.payment_preimage ?? null,
      payment_hash: result.payment_preimage ? sha256hex(result.payment_preimage) : undefined,
      amount_msat: got,
      amount_sent_msat: sent,
      fee_msat: Math.max(0, sent - got),
      trace: trace.state,
    });
  }

  /**
   * 打ち切った試みの本当の結果を、CLN の記録（listsendpays、パートごと）から金額で突き合わせて書き足す。
   * まだ途中のパートがあれば、もう少し待ってやり直す（最大 10 回）
   */
  async function settleParts(id, tries = 0) {
    const p = db.get(id);
    if (!p?.payment_hash || live.has(id)) return;
    const abandoned = (p.trace?.attempts ?? []).filter((a) => a.status === 'abandoned' && !a.laterStatus);
    if (!abandoned.length) return;
    const parts = (await cln.call('listsendpays', { payment_hash: p.payment_hash })).payments ?? [];
    const used = new Set();
    let waiting = false;
    for (const a of abandoned) {
      const part = parts.find((x) => !used.has(x) && Number(x.amount_msat) === a.amountMsat);
      if (!part) continue;
      used.add(part);
      if (part.status === 'pending') waiting = true;
      else a.laterStatus = part.status; // failed / complete
    }
    db.update(id, { trace: p.trace });
    if (waiting && tries < 10) setTimeout(() => settleParts(id, tries + 1).catch(() => {}), 60_000);
  }

  /** 結果が分からない送金を CLN の記録（listpays）と突き合わせる */
  async function reconcile(id) {
    const p = db.get(id);
    if (!p || !['pending', 'unknown'].includes(p.status) || live.has(id)) return;
    if (!p.payment_hash) {
      db.update(id, { status: 'unknown', error: p.error ?? 'アプリが止まったため結果が分かりません（payment hash も分かりません）' });
      return;
    }
    const pays = (await cln.listPays(p.payment_hash)).pays ?? [];
    const done = pays.find((x) => x.status === 'complete');
    if (done) {
      const sent = Number(done.amount_sent_msat ?? 0);
      const got = Number(done.amount_msat ?? p.amount_msat ?? 0);
      db.update(id, {
        status: 'complete',
        finished_at: done.completed_at ? new Date(done.completed_at * 1000).toISOString() : new Date().toISOString(),
        preimage: done.preimage ?? null,
        amount_sent_msat: sent,
        fee_msat: got ? Math.max(0, sent - got) : null,
        error: null,
      });
    } else if (pays.length && pays.every((x) => x.status === 'failed')) {
      db.update(id, { status: 'failed', finished_at: new Date().toISOString(), error: p.error ?? 'CLN の記録では失敗' });
    } else if (pays.some((x) => x.status === 'pending')) {
      db.update(id, { status: 'unknown', error: 'CLN ではまだ送金中です' });
      setTimeout(() => reconcile(id).catch(() => {}), 30000);
    } else {
      db.update(id, { status: 'failed', finished_at: new Date().toISOString(), error: p.error ?? 'CLN に送金の記録がありません（送り始める前に止まった）' });
    }
  }

  /** 起動時：前回終わらなかった送金を確かめる */
  async function reconcileAll() {
    for (const p of db.withAbandoned()) settleParts(p.id).catch(() => {});
    for (const p of db.unfinished()) {
      try {
        await reconcile(p.id);
      } catch (e) {
        log.error(`送金 #${p.id} の確認に失敗: ${e.message}`);
      }
    }
  }

  /** 送金中なら、まだ保存していない最新の経路を返す */
  function get(id) {
    const p = db.get(id);
    if (!p) return null;
    const t = live.get(id);
    if (t) p.trace = t.state;
    return p;
  }

  return { prepare, pay, get, reconcile, reconcileAll, info, isLive: (id) => live.has(id) };
}
