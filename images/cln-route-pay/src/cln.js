// CLN の lightning-rpc（Unix ソケット、JSON-RPC 2.0）
//
// 経路を知るために、送金はソケットで xpay を呼び、notifications を有効にして
// xpay の進み具合（message 通知）を受け取る。clnrest ではこの通知が届かないので使わない。
import { createConnection } from 'node:net';
import { readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export class ClnError extends Error {
  constructor(message, status, code, data) {
    super(message);
    this.status = status;
    this.code = code; // CLN のエラーコード
    this.data = data;
  }
}

/** 権限エラーのときに、このプロセスから見えるソケットまわりの状態を説明する */
export function describeSocketAccess(socketPath) {
  const st = (p) => {
    try {
      const s = statSync(p);
      return `${s.uid}:${s.gid} ${(s.mode & 0o7777).toString(8).padStart(4, '0')}`;
    } catch (e) {
      return e.code === 'EACCES' ? '見られない（フォルダに入れない）' : e.code === 'ENOENT' ? 'ない' : e.code || e.message;
    }
  };
  let caps = '';
  try {
    const eff = readFileSync('/proc/self/status', 'utf8').match(/^CapEff:\s*([0-9a-f]+)/m)?.[1];
    if (eff) caps = BigInt(`0x${eff}`) === 0n ? '特権なし' : (BigInt(`0x${eff}`) >> 1n) & 1n ? '特権あり（DAC_OVERRIDE を含む）' : `特権あり（${eff}）`;
  } catch {
    /* /proc がない */
  }
  const uid = process.getuid?.() ?? '?';
  const gid = process.getgid?.() ?? '?';
  return `フォルダ ${dirname(socketPath)}: ${st(dirname(socketPath))}、ソケット: ${st(socketPath)}、このアプリ: ${uid}:${gid}${caps ? ` ${caps}` : ''}`;
}

/**
 * JSON-RPC の応答・通知は「JSON ＋ 空行」で区切られて届く。
 * 文字列の中に空行は入らない（JSON の改行は \n とエスケープされる）ので、空行で切ればよい
 */
export function splitMessages(buf) {
  const out = [];
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const chunk = buf.slice(0, i);
    buf = buf.slice(i + 2);
    if (chunk.trim()) out.push(JSON.parse(chunk));
  }
  return { messages: out, rest: buf };
}

export function createCln({ clnRpcSocket }) {
  let seq = 0;

  /**
   * 1 回呼ぶ（呼ぶたびにつなぎ直す）。onMessage を渡すと notifications を有効にして、
   * そのコマンドの message 通知を届くたびに渡す
   */
  function call(method, params = {}, { onMessage = null, timeoutMs = 30000 } = {}) {
    return new Promise((resolvePromise, reject) => {
      const sock = createConnection(clnRpcSocket);
      const id = `crp-${process.pid}-${++seq}`;
      let buf = '';
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        sock.destroy();
        if (err) reject(err);
        else resolvePromise(value);
      };
      sock.setEncoding('utf8');
      if (timeoutMs) sock.setTimeout(timeoutMs, () => finish(new ClnError('CLN が応答しません（タイムアウト）', 504)));
      sock.on('connect', () => {
        if (onMessage) sock.write(JSON.stringify({ jsonrpc: '2.0', id: `${id}-n`, method: 'notifications', params: { enable: true } }));
        sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
      sock.on('data', (d) => {
        buf += d;
        let parsed;
        try {
          parsed = splitMessages(buf);
        } catch (e) {
          return finish(new ClnError(`CLN の応答を読めません: ${e.message}`, 502));
        }
        buf = parsed.rest;
        for (const msg of parsed.messages) {
          if (msg.method) {
            // 通知。params.id がこのコマンドのものだけ見る
            if (onMessage && msg.method === 'message' && msg.params?.id === id) {
              try {
                onMessage({ level: String(msg.params.level ?? ''), message: String(msg.params.message ?? '') });
              } catch (e) {
                console.error('通知の処理に失敗:', e);
              }
            }
            continue;
          }
          if (msg.id !== id) continue; // notifications の応答
          if (msg.error) finish(new ClnError(String(msg.error.message ?? 'CLN のエラー'), 400, msg.error.code, msg.error.data));
          else finish(null, msg.result ?? {});
        }
      });
      sock.on('end', () => finish(new ClnError('CLN が応答の途中で切断しました', 502)));
      sock.on('error', (e) => {
        const why =
          e.code === 'EACCES' || e.code === 'EPERM'
            ? `CLN のソケットに接続する権限がありません（${clnRpcSocket}）。CLN と同じユーザーで動かすか、root で動かすなら DAC_OVERRIDE の特権を付けてください。いまの状態: ${describeSocketAccess(clnRpcSocket)}`
            : e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
              ? `CLN のソケットが見つかりません（${clnRpcSocket}）。CLN が起動しているか、パスが正しいか確かめてください`
              : `CLN のソケットに接続できません（${clnRpcSocket}）: ${e.message}`;
        finish(new ClnError(why, 502));
      });
    });
  }

  return {
    call,
    getInfo: () => call('getinfo'),
    decode: (string) => call('decode', { string }),
    fetchBip353: (address) => call('fetchbip353', { address }),
    /** 送れる額の合計（チャネルごとの spendable_msat の和） */
    async spendableMsat() {
      const r = await call('listpeerchannels');
      let sum = 0;
      for (const c of r.channels ?? []) {
        if (c.state === 'CHANNELD_NORMAL' && c.peer_connected !== false) sum += Number(c.spendable_msat ?? 0);
      }
      return sum;
    },
    /** ノードの別名。無ければ null */
    async alias(nodeId) {
      const r = await call('listnodes', { id: nodeId });
      return r.nodes?.[0]?.alias || null;
    },
    listPays: (paymentHash) => call('listpays', { payment_hash: paymentHash }),
    /** xpay。経路の進み具合を onMessage に渡す。retry_for を過ぎても返らなければ切る */
    xpay(params, onMessage) {
      const retryFor = Number(params.retry_for ?? 60);
      return call('xpay', params, { onMessage, timeoutMs: (retryFor + 300) * 1000 });
    },
  };
}
