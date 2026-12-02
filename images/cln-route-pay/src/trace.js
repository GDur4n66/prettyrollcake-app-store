// xpay の message 通知から「試した経路」の一覧を組み立てる
//
// xpay（CLN v24.11〜、v26.06.10 で確認）は送金中に次のような通知を送ってくる:
//   routes for 50000000msat = {"routes":[{"amount_msat":…,"path":[{"short_channel_id_dir":"108x2x0/1",
//       "node_id_in":"03…","node_id_out":"02…","amount_in_msat":…,"amount_out_msat":…,"cltv_in":…,"cltv_out":…},…]}]}
//   ->02…->03…: doing askrene-reserve                 その経路で送り始める
//   ->02…->03…: Error temporary_channel_failure for path ->02…->03…, from 02…   失敗（どこで何が）
//   ->02…->03…: We got temporary_channel_failure for 108x3x0/1, assuming it can't carry 50000000msat
//   ->02…->03…: Success: preimage=…                   成功
// 先頭の「->ノード->ノード」が経路（自分の次のノードから受取人まで）。
// 文言は版によって変わりうるので、読めない行は生のログとして残し、画面でも見られるようにする。

const PATH_RE = /^((?:->[0-9a-f]{66})+): ([\s\S]*)$/;
const ROUTES_RE = /^routes for (\d+)msat = ([\s\S]*)$/;
const ERROR_RE = /^Error (\S+) for path (?:->[0-9a-f]{66})+, from (\S+)/;
const GOT_RE = /^We got (\S+) for (\S+), ([\s\S]*)$/;
const SUCCESS_RE = /^Success: preimage=([0-9a-f]{64})/;

const nodesOf = (pathStr) => pathStr.split('->').filter(Boolean);
const samePath = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** 経路の 1 区間（自分のノードの分を含む）を画面向けの形にする */
function hopFromRoute(h) {
  return {
    from: h.node_id_in,
    to: h.node_id_out,
    scid: h.short_channel_id_dir ?? null,
    amountInMsat: Number(h.amount_in_msat ?? 0),
    amountOutMsat: Number(h.amount_out_msat ?? 0),
    cltvIn: h.cltv_in ?? null,
    cltvOut: h.cltv_out ?? null,
  };
}

export function createTrace(init = null) {
  const t = init ?? { attempts: [], pendingRoutes: [], log: [] };

  function find(nodes, { create = true } = {}) {
    // まだ結果の出ていない、同じ経路の試みを古い順に探す
    let a = t.attempts.find((x) => x.status === 'pending' && samePath(x.nodes, nodes));
    if (!a) a = [...t.attempts].reverse().find((x) => samePath(x.nodes, nodes));
    if (!a && create) a = start(nodes);
    return a;
  }

  function start(nodes) {
    // 経路探しの結果（routes for …）から、同じノードの並びのものを取り出す
    const i = t.pendingRoutes.findIndex((r) => samePath(r.path.map((h) => h.node_id_out), nodes));
    const route = i >= 0 ? t.pendingRoutes.splice(i, 1)[0] : null;
    const a = {
      n: t.attempts.length + 1,
      nodes,
      hops: route ? route.path.map(hopFromRoute) : null,
      amountMsat: route ? Number(route.amount_msat ?? 0) : null,
      probabilityPpm: route?.probability_ppm ?? null,
      status: 'pending',
      failCode: null,
      failAt: null, // 失敗を返したノード（'destination'・'local node' か ノード ID）
      notes: [],
      startedAt: new Date().toISOString(),
      endedAt: null,
    };
    t.attempts.push(a);
    return a;
  }

  /** 通知 1 件を取り込む。経路に関わる行なら true */
  function push({ level, message }) {
    const at = new Date().toISOString();
    t.log.push({ at, level, message: message.length > 20000 ? `${message.slice(0, 20000)}…` : message });

    const r = message.match(ROUTES_RE);
    if (r) {
      try {
        const j = JSON.parse(r[2]);
        for (const route of j.routes ?? []) if (Array.isArray(route.path)) t.pendingRoutes.push(route);
      } catch {
        /* 読めなければ生のログだけ */
      }
      return true;
    }

    const m = message.match(PATH_RE);
    if (!m) return false;
    const nodes = nodesOf(m[1]);
    const rest = m[2];

    if (/^doing askrene-reserve/.test(rest)) {
      start(nodes);
      return true;
    }
    const a = find(nodes);
    const e = rest.match(ERROR_RE);
    const s = rest.match(SUCCESS_RE);
    const g = rest.match(GOT_RE);
    if (s) {
      a.status = 'success';
      a.endedAt = at;
    } else if (e) {
      a.status = 'failed';
      a.failCode = e[1];
      a.failAt = e[2] === 'destination' ? 'destination' : e[2] === 'local' ? 'local node' : e[2];
      a.endedAt = at;
    } else if (g) {
      a.notes.push({ code: g[1], scid: g[2], text: g[3] });
    } else if (!/^Reserve done!|^waiting/.test(rest)) {
      // 予約・ onion 作りの失敗などは UNUSUAL で届く。経路に付けておく
      a.notes.push({ text: rest });
      if (level === 'unusual' || level === 'broken') {
        if (a.status === 'pending' && /failed/i.test(rest)) {
          a.status = 'failed';
          a.failCode = a.failCode ?? 'local_error';
          a.endedAt = at;
        }
      }
    }
    return true;
  }

  /**
   * xpay が返ったあと、結果が出ないまま残った試みを閉じる。
   * あきらめた時点でまだ途中だった分は 'abandoned'（打ち切り）。本当の結果は後で listsendpays から書き足す
   */
  function close() {
    for (const a of t.attempts) {
      if (a.status === 'pending') {
        a.status = 'abandoned';
        a.endedAt = a.endedAt ?? new Date().toISOString();
      }
    }
  }

  return { state: t, push, close };
}

/** 区間ごとに、そのノードが取った手数料を足す（最初の区間は自分のノードなので 0） */
export function feesByNode(hops) {
  return (hops ?? []).map((h) => ({ ...h, feeMsat: Math.max(0, h.amountInMsat - h.amountOutMsat) }));
}
