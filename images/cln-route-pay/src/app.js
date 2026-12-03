// HTTP のルーティング
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from './config.js';
import { verifyPassword, createSessions, createLoginLimiter } from './auth.js';
import { satToMsat } from './payments.js';
import { feesByNode } from './trace.js';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NODE_ID_RE = /^0[23][0-9a-f]{64}$/;

export function createApp({ config, cln, db, payments, monitor = null, publicDir = resolve(ROOT, 'public') }) {
  const sessions = createSessions({ hours: config.sessionHours });
  const limiter = createLoginLimiter();

  // ノードの別名（1 時間覚えておく）
  const aliases = new Map();
  async function aliasesFor(ids) {
    const out = {};
    const todo = [];
    for (const id of ids) {
      const c = aliases.get(id);
      if (c && c.at > Date.now() - 3600_000) out[id] = c.alias;
      else todo.push(id);
    }
    await Promise.all(
      todo.slice(0, 40).map(async (id) => {
        const alias = await cln.alias(id).catch(() => null);
        aliases.set(id, { alias, at: Date.now() });
        out[id] = alias;
      }),
    );
    return out;
  }

  async function state() {
    const [info, spendable] = await Promise.all([payments.info(), cln.spendableMsat().catch(() => null)]);
    return {
      node: { alias: info.alias, id: info.id, version: info.version, network: info.network },
      spendableMsat: spendable,
      monitor: monitor?.status() ?? { enabled: false },
    };
  }

  async function detail(id) {
    const p = payments.get(id);
    if (!p) throw new HttpError(404, `送金 #${id} はありません`);
    const attempts = (p.trace?.attempts ?? []).map((a) => ({ ...a, hops: a.hops ? feesByNode(a.hops) : null }));
    const ids = new Set();
    for (const a of attempts) {
      for (const n of a.nodes) ids.add(n);
      for (const h of a.hops ?? []) ids.add(h.from);
      if (NODE_ID_RE.test(a.failAt ?? '')) ids.add(a.failAt);
    }
    if (p.destination) ids.add(p.destination);
    const own = (await payments.info()).id;
    return {
      id: p.id,
      createdAt: p.created_at,
      finishedAt: p.finished_at,
      status: p.status,
      live: payments.isLive(p.id),
      input: p.input,
      kind: p.kind,
      target: p.target,
      destination: p.destination,
      description: p.description,
      comment: p.comment,
      amountMsat: p.amount_msat,
      amountSentMsat: p.amount_sent_msat,
      feeMsat: p.fee_msat,
      maxFeeMsat: p.max_fee_msat,
      paymentHash: p.payment_hash,
      preimage: p.preimage,
      bolt11: p.bolt11,
      error: p.error,
      warnings: p.warnings ?? [],
      attempts,
      log: p.trace?.log ?? [],
      ownId: own,
      aliases: await aliasesFor([...ids].filter((x) => x !== own)),
    };
  }

  // --- HTTP ---
  function cookie(req, name) {
    for (const part of (req.headers.cookie || '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
    return null;
  }

  function send(res, status, body, headers = {}) {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    res.writeHead(status, {
      'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  }

  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'JSON で送ってください');
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) throw new HttpError(413, '送信内容が大きすぎます');
      chunks.push(c);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'JSON が不正です');
    }
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return req.headers['sec-fetch-site'] !== 'cross-site';
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  const sessionCookie = (token, maxAge) =>
    `crp_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`;

  function checkPassword(req, password) {
    const ip = req.socket.remoteAddress || '';
    if (limiter.blocked(ip)) throw new HttpError(429, 'パスワードの失敗が続いたため、しばらく待ってください');
    if (!verifyPassword(password ?? '', config.passwordHash)) {
      limiter.fail(ip);
      throw new HttpError(401.1, 'パスワードが違います');
    }
    limiter.reset(ip);
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && STATIC[path]) {
        const [file, type] = STATIC[path];
        const full = resolve(publicDir, file);
        if (!existsSync(full)) throw new HttpError(404, 'not found');
        return send(res, 200, readFileSync(full), { 'Content-Type': type });
      }
      if (!path.startsWith('/api/')) throw new HttpError(404, 'not found');
      if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, '別のサイトからの操作は受け付けません');

      if (path === '/api/login' && req.method === 'POST') {
        const body = await readJson(req);
        checkPassword(req, body.password);
        return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(sessions.create(), sessions.maxAgeSec) });
      }
      if (path === '/api/logout' && req.method === 'POST') {
        sessions.destroy(cookie(req, 'crp_session'));
        return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
      }

      if (!sessions.valid(cookie(req, 'crp_session'))) throw new HttpError(401, 'ログインしてください');

      if (path === '/api/state' && req.method === 'GET') return send(res, 200, await state());
      if (path === '/api/prepare' && req.method === 'POST') {
        const body = await readJson(req);
        return send(res, 200, await payments.prepare(body.input));
      }
      if (path === '/api/pay' && req.method === 'POST') {
        // ログイン中ならパスワードの入れ直しはしない（確認画面で「払う」を押すだけ。ユーザーの希望、0.1.1）
        const body = await readJson(req);
        return send(
          res,
          200,
          await payments.pay({
            token: body.token,
            amountMsat: satToMsat(body.amountSat),
            maxFeeMsat: satToMsat(body.maxFeeSat),
            comment: body.comment,
          }),
        );
      }
      if (path === '/api/payments' && req.method === 'GET') {
        const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) | 0);
        return send(res, 200, { payments: db.list(100, offset) });
      }
      const m = path.match(/^\/api\/payments\/(\d{1,12})$/);
      if (m && req.method === 'GET') return send(res, 200, await detail(Number(m[1])));
      throw new HttpError(404, 'not found');
    } catch (e) {
      // 401.1 はパスワードの入れ直しの失敗（ログイン切れと区別するため、画面には 400 で返す）
      const status = e.status === 401.1 ? 400 : e.status && e.status >= 400 && e.status < 600 ? Math.floor(e.status) : 500;
      if (status >= 500) console.error(e);
      return send(res, status, { error: e.message || 'エラー' });
    }
  };
}
