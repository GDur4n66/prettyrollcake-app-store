// 入力された宛先を読んで「何に・いくら払うか」を決める
//
//   lnbc…（BOLT11）          そのまま xpay
//   lno1…（BOLT12 オファー）  xpay がインボイスを取りに行く
//   ₿名前@ドメイン・名前@ドメイン  まず BIP353（fetchbip353）、オファーが無ければ LNURL のライトニングアドレス
//   lnurl1…・lnurlp://…       LNURL-pay。アプリがインボイスをもらってから xpay
import { createHash } from 'node:crypto';

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

// --- bech32（LNURL を読むだけ。長さの上限は付けない） ---
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
  }
  return chk;
}
export function bech32Decode(str) {
  const s = str.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (pos < 1 || pos + 7 > s.length) throw new InputError('bech32 の形ではありません');
  const hrp = s.slice(0, pos);
  const data = [...s.slice(pos + 1)].map((c) => {
    const v = CHARSET.indexOf(c);
    if (v < 0) throw new InputError('bech32 に使えない文字があります');
    return v;
  });
  const hrpx = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
  if (polymod(hrpx.concat(data)) !== 1) throw new InputError('bech32 のチェックサムが合いません（写し間違い？）');
  let acc = 0;
  let bits = 0;
  const out = [];
  for (const v of data.slice(0, -6)) {
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return { hrp, bytes: Buffer.from(out) };
}

/** 入力の形を見分ける（ネットワークにはまだ出ない） */
export function classify(raw) {
  let s = String(raw ?? '').trim();
  if (!s) throw new InputError('宛先を入れてください');
  if (s.length > 4000) throw new InputError('長すぎます');
  s = s.replace(/^lightning:/i, '').replace(/^bitcoin:[^?]*\?(?:.*&)?lightning=([^&]+).*$/i, (_, v) => decodeURIComponent(v));
  const lower = s.toLowerCase();
  if (/^ln(bc|tb|bcrt|tbs)[0-9]/.test(lower)) return { kind: 'bolt11', value: lower };
  if (lower.startsWith('lno1')) return { kind: 'offer', value: lower };
  if (lower.startsWith('lni1')) throw new InputError('BOLT12 のインボイス（lni1…）は直接払えません。オファー（lno1…）を入れてください');
  if (lower.startsWith('lnurl1')) {
    const { bytes } = bech32Decode(lower);
    return { kind: 'lnurl', url: bytes.toString('utf8') };
  }
  if (/^lnurl[pw]:\/\//.test(lower)) {
    if (lower.startsWith('lnurlw')) throw new InputError('LNURL-withdraw（引き出し）には対応していません。払う宛先を入れてください');
    const rest = s.slice('lnurlp://'.length);
    return { kind: 'lnurl', url: `${/\.onion(?:[:/]|$)/.test(rest) ? 'http' : 'https'}://${rest}` };
  }
  const addr = s.replace(/^₿/, '');
  const m = addr.match(/^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z0-9-]+)$/i);
  if (m) return { kind: 'address', user: m[1].toLowerCase(), domain: m[2].toLowerCase(), value: `${m[1].toLowerCase()}@${m[2].toLowerCase()}` };
  throw new InputError('読めない宛先です。インボイス（lnbc…）、オファー（lno1…）、ライトニングアドレス（名前@ドメイン）、LNURL のどれかを入れてください');
}

/** LNURL のメタデータから説明文を取り出す */
function metaText(metadata) {
  try {
    const arr = JSON.parse(metadata);
    const plain = arr.find((x) => x[0] === 'text/plain')?.[1];
    const id = arr.find((x) => x[0] === 'text/identifier' || x[0] === 'text/email')?.[1];
    return { text: String(plain ?? ''), identifier: id ? String(id) : null };
  } catch {
    return { text: '', identifier: null };
  }
}

/**
 * 外の LNURL サーバーに聞く。
 * allowHttp は確認用（regtest で http の偽サーバーを使う）。本番では https だけ
 */
export function createLnurlClient({ allowHttp = false, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  async function getJson(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new InputError(`URL の形ではありません: ${url}`);
    }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new InputError(`https ではない LNURL には払いません（${u.origin}）`);
    let res;
    try {
      res = await fetchImpl(u, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new InputError(`${u.host} に接続できません: ${e.cause?.message || e.message}`);
    }
    const text = await res.text();
    if (text.length > 200000) throw new InputError(`${u.host} の応答が大きすぎます`);
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new InputError(`${u.host} の応答が JSON ではありません（HTTP ${res.status}）`);
    }
    if (j?.status === 'ERROR') throw new InputError(`${u.host} が断りました: ${j.reason ?? '理由なし'}`);
    if (!res.ok) throw new InputError(`${u.host} が HTTP ${res.status} を返しました`);
    return j;
  }

  /** LNURL-pay の最初の問い合わせ */
  async function payRequest(url) {
    const j = await getJson(url);
    if (j.tag !== 'payRequest') throw new InputError(`支払い用の LNURL ではありません（tag: ${j.tag ?? 'なし'}）`);
    const min = Number(j.minSendable);
    const max = Number(j.maxSendable);
    if (!j.callback || !Number.isFinite(min) || !Number.isFinite(max) || min > max || min < 1) {
      throw new InputError('LNURL の応答が足りません（callback・minSendable・maxSendable）');
    }
    const meta = metaText(j.metadata);
    return {
      callback: String(j.callback),
      minSendableMsat: min,
      maxSendableMsat: max,
      metadata: String(j.metadata ?? ''),
      description: meta.text,
      identifier: meta.identifier,
      commentAllowed: Math.max(0, Number(j.commentAllowed ?? 0) || 0),
      host: new URL(url).host,
    };
  }

  /** コールバックでインボイスをもらう */
  async function fetchInvoice(lnurl, amountMsat, comment) {
    const cb = new URL(lnurl.callback);
    cb.searchParams.set('amount', String(amountMsat));
    if (comment && lnurl.commentAllowed > 0) cb.searchParams.set('comment', comment.slice(0, lnurl.commentAllowed));
    const j = await getJson(cb.toString());
    if (!j.pr || typeof j.pr !== 'string') throw new InputError(`${cb.host} がインボイスを返しませんでした`);
    return { pr: j.pr.trim().toLowerCase(), successAction: j.successAction ?? null };
  }

  return { payRequest, fetchInvoice, getJson };
}

/** LNURL のメタデータの SHA-256（インボイスの description_hash と比べる） */
export const metadataHash = (metadata) => createHash('sha256').update(metadata, 'utf8').digest('hex');
