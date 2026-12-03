// clnrest の WebSocket（socket.io）から CLN 全体の通知を受け取る
//
// clnrest は全部の通知（subscribe "*"）を socket.io の "message" イベントで流す。
// つなぐには method=listclnrest-notifications を通すルーンが要る（rune ヘッダー）。
// 依存を増やさないため、WebSocket（RFC 6455）と Engine.IO v4 / socket.io v5 の必要な分だけを書く。
import { connect as tlsConnect } from 'node:tls';
import { connect as netConnect } from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** クライアントからのフレーム（必ずマスクする） */
function frame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const mask = randomBytes(4);
  let head;
  if (data.length < 126) {
    head = Buffer.from([0x80 | opcode, 0x80 | data.length]);
  } else if (data.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(data.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(data.length), 2);
  }
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, masked]);
}

/** 受け取ったバイト列からフレームを切り出す。足りなければ null */
export function parseFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const maskKey = masked ? buf.subarray(off, off + 4) : null;
  if (masked) off += 4;
  if (buf.length < off + len) return null;
  let payload = buf.subarray(off, off + len);
  if (maskKey) payload = Buffer.from(payload.map((b, i) => b ^ maskKey[i & 3]));
  return { fin, opcode, payload, size: off + len };
}

/**
 * つなぎっぱなしにして、切れたらつなぎ直す。
 * イベント: 'notification'（通知 1 件）、'connected'、'disconnected'（理由）
 */
export function createClnrestListener({ url, rune, caCert = null, log = console }) {
  const ev = new EventEmitter();
  const u = new URL(url);
  const isTls = u.protocol === 'https:' || u.protocol === 'wss:';
  let sock = null;
  let stopped = false;
  let retryMs = 1000;
  let retryTimer = null;
  let pingTimer = null;
  let status = { connected: false, error: null, since: null };

  const setStatus = (s) => {
    status = { ...status, ...s };
  };

  function scheduleReconnect(reason) {
    clearTimeout(pingTimer);
    if (status.connected) ev.emit('disconnected', reason);
    setStatus({ connected: false, error: reason });
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(open, retryMs);
    retryMs = Math.min(retryMs * 2, 60000);
  }

  function open() {
    if (stopped) return;
    const port = Number(u.port || (isTls ? 443 : 80));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let ca;
    try {
      ca = caCert ? readFileSync(caCert) : undefined;
    } catch (e) {
      return scheduleReconnect(`CA 証明書を読めません（${caCert}）: ${e.message}`);
    }
    // clnrest の証明書は IP 用に作られていないので、CA で署名されていればホスト名は見ない
    const opts = isTls
      ? { host, port, ALPNProtocols: ['http/1.1'], ...(ca ? { ca, checkServerIdentity: () => undefined } : { rejectUnauthorized: false }) }
      : { host, port };
    const s = isTls ? tlsConnect(opts) : netConnect(opts);
    sock = s;
    const key = randomBytes(16).toString('base64');
    let handshaken = false;
    let buf = Buffer.alloc(0);
    let fragments = [];
    let closedReason = null;

    s.setTimeout(20000, () => s.destroy(new Error('応答がありません（タイムアウト）')));
    s.once(isTls ? 'secureConnect' : 'connect', () => {
      s.write(
        [
          `GET ${u.pathname.replace(/\/$/, '')}/socket.io/?EIO=4&transport=websocket HTTP/1.1`,
          `Host: ${u.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          `rune: ${rune}`,
          '',
          '',
        ].join('\r\n'),
      );
    });

    const send = (text) => s.writable && s.write(frame(0x1, text));

    function onPacket(text) {
      // Engine.IO: 0=open 2=ping 3=pong 4=message。socket.io: 40=接続 42=イベント 44=接続エラー
      if (text[0] === '0') {
        try {
          const o = JSON.parse(text.slice(1));
          if (o.pingInterval) {
            s.setTimeout(Number(o.pingInterval) + Number(o.pingTimeout ?? 20000) + 5000);
          }
        } catch {
          /* 既定のまま */
        }
        send('40');
      } else if (text === '2') {
        send('3');
      } else if (text.startsWith('40')) {
        retryMs = 1000;
        setStatus({ connected: true, error: null, since: new Date().toISOString() });
        ev.emit('connected');
      } else if (text.startsWith('44')) {
        let msg = text.slice(2);
        try {
          msg = JSON.parse(msg).message ?? msg;
        } catch {
          /* そのまま */
        }
        closedReason = `clnrest が断りました: ${msg}`;
        s.end();
      } else if (text.startsWith('42')) {
        let arr;
        try {
          arr = JSON.parse(text.slice(2));
        } catch {
          return;
        }
        if (Array.isArray(arr) && arr[0] === 'message') ev.emit('notification', arr[1]);
      }
    }

    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!handshaken) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('latin1');
        buf = buf.subarray(end + 4);
        const statusLine = head.split('\r\n')[0];
        if (!/^HTTP\/1\.1 101/.test(statusLine)) {
          closedReason = `clnrest につなげません（${statusLine}）${/40[13]/.test(statusLine) ? '。ルーンが通りません' : ''}`;
          return s.end();
        }
        const accept = head.match(/^sec-websocket-accept:\s*(\S+)/im)?.[1];
        const expect = createHash('sha1').update(key + WS_GUID).digest('base64');
        if (accept !== expect) {
          closedReason = 'WebSocket の応答が不正です';
          return s.end();
        }
        handshaken = true;
      }
      let f;
      while ((f = parseFrame(buf))) {
        buf = buf.subarray(f.size);
        if (f.opcode === 0x8) {
          closedReason = closedReason ?? 'clnrest が接続を閉じました';
          s.end();
        } else if (f.opcode === 0x9) {
          s.write(frame(0xa, f.payload));
        } else if (f.opcode === 0x1 || f.opcode === 0x0) {
          fragments.push(f.payload);
          if (f.fin) {
            const text = Buffer.concat(fragments).toString('utf8');
            fragments = [];
            onPacket(text);
          }
        }
      }
    });
    s.on('error', (e) => {
      closedReason = closedReason ?? `clnrest に接続できません（${u.host}）: ${e.message}`;
    });
    s.on('close', () => {
      if (sock === s) sock = null;
      if (!stopped) {
        if (closedReason) log.error?.(closedReason);
        scheduleReconnect(closedReason ?? '接続が切れました');
      }
    });
  }

  return Object.assign(ev, {
    start() {
      stopped = false;
      open();
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(pingTimer);
      sock?.destroy();
    },
    status: () => ({ ...status }),
  });
}
