// ほかのアプリの送金を、CLN 全体の通知（clnrest の WebSocket）から記録する
//
// xpay は、どこから呼ばれても試行ごとに次の通知を出す（v25.09〜、v26.06.10 で確認）:
//   pay_part_start: { payment_hash, groupid, partid, total_payment_msat, attempt_msat,
//                     hops: [{ next_node, short_channel_id, direction, channel_in_msat, channel_out_msat }] }
//   pay_part_end:   { payment_hash, groupid, partid, status: success|failure, duration,
//                     failed_node_id?, failed_short_channel_id?, failed_direction?, error_code?, error_message? }
// sendpay_success / sendpay_failure は xpay を通らない送金（sendpay を直接使うもの）でも出る。
// 結果（金額・手数料・preimage・説明）は通知が落ち着いてから listpays で補う。
// このアプリ自身の送金（kind != external）は経路を自分で記録しているので無視する。
// groupid は 2^53 を超えるので数として扱わない（payment_hash と partid で見分ける）。

const nowIso = () => new Date().toISOString();

/** xpay の通知の hops を、画面で使う形（trace.js と同じ）にする */
export function hopsFromNotification(hops, ownId) {
  let from = ownId;
  return (hops ?? []).map((h) => {
    const hop = {
      from,
      to: h.next_node,
      scid: h.short_channel_id ? `${h.short_channel_id}/${h.direction ?? 0}` : null,
      amountInMsat: Number(h.channel_in_msat ?? 0),
      amountOutMsat: Number(h.channel_out_msat ?? 0),
      cltvIn: null,
      cltvOut: null,
    };
    from = h.next_node;
    return hop;
  });
}

export function createWatcher({ cln, db, ownId, log = console, settleDelayMs = 3000 }) {
  const timers = new Map(); // hash → 結果を確かめるタイマー
  let lastEventAt = null;
  let recorded = 0;

  const emptyTrace = () => ({ attempts: [], pendingRoutes: [], log: [] });

  function record(hash, init) {
    let p = db.externalByHash(hash);
    if (p && p.status !== 'pending' && init?.restart) {
      // 終わった送金の hash で、また送り始めた（やり直し）。同じ記録に続けて足す
      db.update(p.id, { status: 'pending', finished_at: null });
      p = db.externalByHash(hash);
    }
    if (p) return p;
    const id = db.insert({
      created_at: nowIso(),
      status: 'pending',
      input: '',
      kind: 'external',
      target: null,
      destination: init?.destination ?? null,
      description: null,
      amount_msat: init?.amountMsat ?? null,
      payment_hash: hash,
      warnings: [],
      trace: emptyTrace(),
    });
    recorded += 1;
    return db.get(id);
  }

  function pushLog(trace, kind, body) {
    trace.log.push({ at: nowIso(), level: 'notify', message: `${kind} ${JSON.stringify(body).slice(0, 4000)}` });
  }

  function onPartStart(n) {
    const hash = n.payment_hash;
    if (!hash || db.isOwnHash(hash)) return;
    const hops = hopsFromNotification(n.hops, ownId);
    const nodes = hops.map((h) => h.to);
    const p = record(hash, { destination: nodes[nodes.length - 1] ?? null, amountMsat: Number(n.total_payment_msat ?? 0) || null, restart: true });
    const trace = p.trace ?? emptyTrace();
    trace.attempts.push({
      n: trace.attempts.length + 1,
      partid: n.partid ?? null,
      nodes,
      hops,
      amountMsat: Number(n.attempt_msat ?? 0) || null,
      probabilityPpm: null,
      status: 'pending',
      failCode: null,
      failAt: null,
      notes: [],
      startedAt: nowIso(),
      endedAt: null,
    });
    pushLog(trace, 'pay_part_start', n);
    db.update(p.id, { trace });
  }

  function onPartEnd(n) {
    const hash = n.payment_hash;
    if (!hash || db.isOwnHash(hash)) return;
    const p = db.externalByHash(hash);
    if (!p) return; // 始まりを見ていない（このアプリが動き出す前に始まった送金）
    const trace = p.trace ?? emptyTrace();
    const a =
      [...trace.attempts].reverse().find((x) => x.partid === n.partid && x.status === 'pending') ??
      [...trace.attempts].reverse().find((x) => x.partid === n.partid);
    if (a) {
      a.endedAt = nowIso();
      if (n.status === 'success') {
        a.status = 'success';
      } else {
        a.status = 'failed';
        a.failCode = n.error_message || (n.error_code !== undefined ? `code ${n.error_code}` : 'unknown');
        const last = a.nodes[a.nodes.length - 1];
        a.failAt = n.failed_node_id ? (n.failed_node_id === last ? 'destination' : n.failed_node_id) : n.failed_short_channel_id ? 'local node' : null;
        if (n.failed_short_channel_id) a.notes.push({ code: a.failCode, scid: `${n.failed_short_channel_id}/${n.failed_direction ?? 0}`, text: '通らなかったチャネル' });
      }
    }
    pushLog(trace, 'pay_part_end', n);
    db.update(p.id, { trace });
    settleLater(hash);
  }

  function onSendpay(kind, n) {
    const hash = n.payment_hash ?? n.data?.payment_hash;
    if (!hash || db.isOwnHash(hash)) return;
    // xpay なら pay_part_start で記録ができている。無ければ xpay を通らない送金（経路は分からない）
    const p = db.externalByHash(hash) ?? record(hash, { destination: n.destination ?? n.data?.destination ?? null, amountMsat: Number(n.amount_msat ?? n.data?.amount_msat ?? 0) || null });
    const trace = p.trace ?? emptyTrace();
    pushLog(trace, kind, n);
    db.update(p.id, { trace });
    settleLater(hash);
  }

  function settleLater(hash, delay = settleDelayMs, tries = 0) {
    clearTimeout(timers.get(hash));
    timers.set(
      hash,
      setTimeout(() => {
        timers.delete(hash);
        settle(hash, tries).catch((e) => log.error?.(`ほかのアプリの送金（${hash.slice(0, 12)}…）の結果を確かめられません: ${e.message}`));
      }, delay).unref(),
    );
  }

  /** listpays で結果を確かめて記録に書く。まだ送金中なら後でもう一度 */
  async function settle(hash, tries = 0) {
    const p = db.externalByHash(hash);
    if (!p) return;
    const pays = (await cln.listPays(hash)).pays ?? [];
    const pay = pays.find((x) => x.status === 'complete') ?? pays.find((x) => x.status === 'pending') ?? pays[pays.length - 1];
    const attempts = p.trace?.attempts ?? [];
    if (!pay || pay.status === 'pending' || attempts.some((a) => a.status === 'pending')) {
      if (tries < 20) settleLater(hash, 30000, tries + 1);
      if (!pay || pay.status === 'pending') return;
    }
    // 送金は終わったのに終わりの通知が来ない試み（通知を取りこぼした・xpay があきらめた）は打ち切り扱い
    if (tries >= 4 && attempts.some((a) => a.status === 'pending')) {
      for (const a of attempts) if (a.status === 'pending') Object.assign(a, { status: 'abandoned', endedAt: nowIso() });
      db.update(p.id, { trace: p.trace });
    }
    // listpays には BOLT11 の説明が入らないので、インボイスを読んで補う
    let description = pay.description ?? p.description;
    if (!description && pay.bolt11 && cln.decode) {
      description = (await cln.decode(pay.bolt11).catch(() => null))?.description ?? null;
    }
    const fields = {
      bolt11: pay.bolt11 ?? pay.bolt12 ?? p.bolt11,
      description,
      destination: pay.destination ?? p.destination,
      target: pay.label ? `ラベル: ${pay.label}` : p.target,
      input: pay.bolt11 ?? pay.bolt12 ?? p.input,
    };
    if (pay.status === 'complete') {
      const sent = Number(pay.amount_sent_msat ?? 0);
      const got = Number(pay.amount_msat ?? p.amount_msat ?? 0);
      db.update(p.id, {
        ...fields,
        status: 'complete',
        finished_at: pay.completed_at ? new Date(pay.completed_at * 1000).toISOString() : nowIso(),
        preimage: pay.preimage ?? null,
        amount_msat: got || p.amount_msat,
        amount_sent_msat: sent,
        fee_msat: got ? Math.max(0, sent - got) : null,
        error: null,
      });
    } else if (pay.status === 'failed') {
      const lastFail = [...attempts].reverse().find((a) => a.status === 'failed');
      db.update(p.id, {
        ...fields,
        status: 'failed',
        finished_at: nowIso(),
        error: lastFail ? `最後のエラー: ${lastFail.failCode}` : '失敗（CLN の記録）',
      });
    }
  }

  function handle(n) {
    if (!n || typeof n !== 'object') return;
    lastEventAt = nowIso();
    try {
      if (n.pay_part_start) onPartStart(n.pay_part_start);
      else if (n.pay_part_end) onPartEnd(n.pay_part_end);
      else if (n.sendpay_success) onSendpay('sendpay_success', n.sendpay_success);
      else if (n.sendpay_failure) onSendpay('sendpay_failure', n.sendpay_failure);
    } catch (e) {
      log.error?.('通知の記録に失敗:', e);
    }
  }

  return {
    handle,
    settle,
    stats: () => ({ lastEventAt, recorded }),
    stop: () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
