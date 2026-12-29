// 公開側の入口。紹介ページ・NIP-11 を返し、WebSocket は数を確かめてから strfry へそのまま流す。
// strfry の画面や /metrics、管理画面には、ここからは届かない
import { createServer, get } from 'node:http';
import { connect } from 'node:net';
import { clientIp, ipKey, isShared, TOR_IP } from './ip.js';
import { encode } from './bech32.js';
import { renderLanding, LANDING_CSS } from './landing.js';

const PASS = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol', 'user-agent'];
const BYTES_PER_SEC = 256 * 1024; // 1 接続が送ってくる量。超えたら読むのを待つ
const BURST = 2 * 1024 * 1024;
const CONNECTS_PER_MIN = 120;

export function createFront({ config, policy, log = console }) {
  const conns = new Set();
  const perKey = new Map();
  let attempts = new Map();
  let attemptsMinute = 0;
  const refused = { banned: 0, tooMany: 0 };
  let info = null;

  function refuse(socket, status, text) {
    socket.write(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\nConnection: close\r\n\r\n${text}`);
    socket.destroySoon();
  }

  function admit(ip) {
    const s = policy.settings();
    if (policy.isIpBanned(ip)) return refused.banned++, ['403 Forbidden', 'banned'];
    if (conns.size >= s.maxConn) return refused.tooMany++, ['503 Service Unavailable', 'relay is full'];
    if (isShared(ip)) return null; // 後ろに何人いるか分からないので、全体の上限だけ
    const key = ipKey(ip);
    const m = Math.floor(Date.now() / 60000);
    if (m !== attemptsMinute) {
      attemptsMinute = m;
      attempts = new Map();
    }
    const n = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, n);
    if ((perKey.get(key) ?? 0) >= s.maxConnPerIp || n > CONNECTS_PER_MIN) return refused.tooMany++, ['429 Too Many Requests', 'too many connections'];
    return null;
  }

  function onUpgrade(req, socket, head, tor) {
    socket.on('error', () => socket.destroy());
    if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) return refuse(socket, '400 Bad Request', 'bad request');
    const ip = tor ? TOR_IP : clientIp(socket.remoteAddress, req.headers, policy.settings().ipSource);
    const no = admit(ip);
    if (no) return refuse(socket, ...no);

    const key = ipKey(ip);
    const conn = { ip, key, socket, since: Date.now() };
    conns.add(conn);
    perKey.set(key, (perKey.get(key) ?? 0) + 1);

    const up = connect(config.strfryPort, '127.0.0.1');
    let opened = false;
    let refill = null;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(refill);
      conns.delete(conn);
      const n = perKey.get(key) - 1;
      if (n > 0) perKey.set(key, n);
      else perKey.delete(key);
      up.destroy();
      socket.destroySoon();
    };
    socket.on('close', close);
    socket.on('end', close);
    up.on('close', close);
    up.on('error', () => {
      if (!opened && !closed) refuse(socket, '502 Bad Gateway', 'relay is starting');
      close();
    });
    up.on('connect', () => {
      opened = true;
      const h = PASS.filter((k) => req.headers[k]).map((k) => `${k}: ${req.headers[k]}\r\n`).join('');
      up.write(`GET / HTTP/1.1\r\nHost: relay\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nx-real-ip: ${ip}\r\n${h}\r\n`);
      if (head.length) up.write(head);
      socket.setTimeout(0);
      socket.setNoDelay(true);
      up.setNoDelay(true);
      socket.setKeepAlive(true, 60_000);
      up.pipe(socket);

      // 相手 → strfry：量を数えながら流す
      let tokens = BURST;
      let last = Date.now();
      let blocked = false;
      const resume = () => !blocked && !refill && socket.resume();
      up.on('drain', () => ((blocked = false), resume()));
      socket.on('data', (d) => {
        const t = Date.now();
        tokens = Math.min(BURST, tokens + ((t - last) / 1000) * BYTES_PER_SEC) - d.length;
        last = t;
        if (!up.write(d)) blocked = true;
        if (tokens < 0 && !refill) refill = setTimeout(() => ((refill = null), resume()), (-tokens / BYTES_PER_SEC) * 1000);
        if (blocked || refill) socket.pause();
      });
    });
  }

  /** strfry の NIP-11 に、受け付けのルールを足す */
  async function relayInfo() {
    const s = policy.settings();
    const base = await new Promise((ok, ng) => {
      const r = get({ host: '127.0.0.1', port: config.strfryPort, path: '/', headers: { accept: 'application/nostr+json' }, timeout: 3000 }, (res) => {
        let b = '';
        res.setEncoding('utf8').on('data', (d) => void (b += d)).on('end', () => {
          try {
            ok(JSON.parse(b));
          } catch (e) {
            ng(e);
          }
        });
      });
      r.on('error', ng).on('timeout', () => r.destroy(new Error('timeout')));
    });
    base.limitation = { ...base.limitation, auth_required: false, payment_required: false, restricted_writes: s.mode !== 'open' };
    if (s.retentionDays) base.retention = [{ kinds: [0, 3, [10000, 19999], [30000, 39999]], time: null }, { time: s.retentionDays * 86400 }];
    return JSON.stringify(base);
  }

  async function onRequest(req, res, tor) {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, {
        'Content-Type': type,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src https:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        ...extra,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' };
    if (req.method === 'OPTIONS') return send(204, 'text/plain', undefined, cors);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'method not allowed');
    const path = req.url.split('?')[0];
    if (path === '/style.css') return send(200, 'text/css; charset=utf-8', LANDING_CSS);
    if (path !== '/') return send(404, 'text/plain', 'not found');
    if (String(req.headers.accept).includes('application/nostr+json')) {
      if (!info || Date.now() - info.at > 5000) info = { at: Date.now(), body: relayInfo() };
      try {
        return send(200, 'application/nostr+json', await info.body, cors);
      } catch {
        info = null;
        return send(503, 'text/plain', 'relay is starting', cors);
      }
    }
    const s = policy.settings();
    const host = /^[\w.:[\]-]{1,255}$/.test(req.headers.host ?? '') ? req.headers.host : 'localhost';
    const address = tor && config.onion ? `ws://${config.onion}` : s.url || `ws://${host}`;
    const lang = /^\s*ja\b/i.test(req.headers['accept-language'] ?? '') ? 'ja' : 'en';
    send(200, 'text/html; charset=utf-8', renderLanding({ settings: s, address, npub: s.owner && encode('npub', s.owner), lang }), { Vary: 'Accept, Accept-Language' });
  }

  function server(tor) {
    const srv = createServer({ maxHeaderSize: 16384, headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
      onRequest(req, res, tor).catch((e) => {
        log.error(`公開ページ: ${e.message}`);
        res.destroy();
      });
    });
    srv.on('upgrade', (req, socket, head) => onUpgrade(req, socket, head, tor));
    return srv;
  }

  const drop = (match) => {
    for (const c of [...conns]) if (match(c)) c.socket.destroy();
  };
  return {
    server: server(false),
    torServer: server(true),
    settingsChanged: () => void (info = null),
    dropBanned: () => drop((c) => policy.isIpBanned(c.ip)),
    closeAll: () => drop(() => true),
    status() {
      const top = [...perKey].sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([key, count]) => ({ ip: key === TOR_IP ? 'Tor' : key, count, shared: isShared(key.replace('/64', '')) }));
      return { connections: conns.size, top, refused };
    },
  };
}
