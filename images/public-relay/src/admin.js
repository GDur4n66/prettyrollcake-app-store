// 管理画面（公開側とは別のポート）
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { ROOT, VERSION } from './config.js';
import { applyPatch, InputError } from './settings.js';
import { encode, parseId, parsePubkey } from './bech32.js';
import { isShared, parseBanIp } from './ip.js';

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const sha = (s) => createHash('sha256').update(s).digest();
const npub = (hex) => encode('npub', hex);
const note = (v) => String(v ?? '').trim().slice(0, 200);

function needPubkey(v) {
  const hex = parsePubkey(v);
  if (!hex) throw new InputError('npub（または 64 桁の hex）を入れてください');
  return hex;
}

export function createAdmin({ config, db, policy, strfry, front, maintenance, log = console }) {
  const fails = { count: 0, until: 0 };

  function authorized(req) {
    if (config.adminNoPassword) return 200;
    if (Date.now() > fails.until) fails.count = 0;
    if (fails.count >= 20) return 429;
    const m = String(req.headers.authorization ?? '').match(/^Basic (.+)$/);
    if (!m) return 401;
    const pass = Buffer.from(m[1], 'base64').toString('utf8').replace(/^[^:]*:/, '');
    if (timingSafeEqual(sha(pass), sha(config.adminPassword))) return 200;
    fails.count++;
    fails.until = Date.now() + 5 * 60_000;
    return 401;
  }

  function sameOrigin(req) {
    if (!req.headers.origin) return !['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']);
    try {
      return new URL(req.headers.origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  async function body(req) {
    let b = '';
    for await (const c of req.setEncoding('utf8')) {
      b += c;
      if (b.length > 256 * 1024) throw new InputError('送信内容が大きすぎます');
    }
    try {
      const v = JSON.parse(b || '{}');
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* 下へ */ }
    throw new InputError('JSON が不正です');
  }

  const view = (e) => ({ id: e.id, npub: npub(e.pubkey), kind: e.kind, content: e.content.slice(0, 500), createdAt: e.createdAt ?? e.created_at, at: e.at, ip: e.ip, banIp: e.ip && !isShared(e.ip) ? parseBanIp(e.ip) : null, reason: e.reason });

  function settingsView() {
    const s = policy.settings();
    return {
      settings: { ...s, owner: s.owner && npub(s.owner) },
      members: db.members().map((m) => ({ npub: npub(m.pubkey), note: m.note })),
      bans: db.bans().map((b) => ({ type: b.type, value: b.type === 'pubkey' ? npub(b.value) : b.value, note: b.note })),
      publish: { lanUrl: config.lanUrl, onion: config.onion, port: config.relayPort, container: config.containerName },
      version: VERSION,
    };
  }

  const ROUTES = {
    'GET /api/status': async () => {
      policy.flush();
      return { running: strfry.running(), startedAt: strfry.startedAt(), ...maintenance.status(), ...front.status(), daily: db.daily(14), ipSource: policy.settings().ipSource };
    },
    'GET /api/settings': async () => settingsView(),
    'POST /api/settings': async (b) => {
      db.saveSettings(applyPatch(policy.settings(), b));
      policy.reload();
      strfry.writeConf();
      front.settingsChanged();
      maintenance.measure();
      if ('retentionDays' in b) maintenance.sweep();
      return settingsView();
    },
    'POST /api/members/add': async (b) => {
      db.addMember(needPubkey(b.npub), note(b.note));
      policy.reload();
      return settingsView();
    },
    'POST /api/members/delete': async (b) => {
      db.delMember(needPubkey(b.npub));
      policy.reload();
      return settingsView();
    },
    'POST /api/bans/add': async (b) => {
      if (b.type === 'pubkey') {
        const hex = needPubkey(b.value);
        if (hex === policy.settings().owner) throw new InputError('自分はブロックできません');
        db.addBan('pubkey', hex, note(b.note));
      } else if (b.type === 'ip') {
        const ip = parseBanIp(b.value);
        if (!ip) throw new InputError('IP アドレスとして読めません');
        if (isShared(ip.replace('/64', ''))) throw new InputError('家の中・Tailscale・Tor などの共有のアドレスはブロックできません（ほかの人も巻き込みます）');
        db.addBan('ip', ip, note(b.note));
      } else throw new InputError('種類が不正です');
      policy.reload();
      front.dropBanned();
      return settingsView();
    },
    'POST /api/bans/delete': async (b) => {
      const value = b.type === 'pubkey' ? needPubkey(b.value) : String(b.value);
      db.delBan(String(b.type), value);
      policy.reload();
      return settingsView();
    },
    'GET /api/recent': async () => {
      const { accepted, rejected } = policy.recent();
      return { accepted: accepted.map(view), rejected: rejected.map(view) };
    },
    'POST /api/search': async (b) => {
      const p = parseId(b.q);
      if (!p) throw new InputError('npub・note・nevent か、64 桁の hex を入れてください');
      const found = [];
      const add = (e) => found.push(view(e));
      if (p.type !== 'pubkey') await strfry.scan({ ids: [p.hex] }, add);
      if (!found.length && p.type !== 'event') await strfry.scan({ authors: [p.hex], limit: 100 }, add);
      return { events: found };
    },
    'POST /api/events/delete': async (b) => {
      const p = parseId(b.id);
      if (!p || p.type === 'pubkey') throw new InputError('投稿の ID が不正です');
      db.addRemoved(p.hex); // 先に登録する。消したあとで同じ投稿が入り直さないように
      await strfry.deleteIds([p.hex]);
      policy.forget((x) => x.id === p.hex);
      maintenance.measure();
      return { ok: true };
    },
    'POST /api/authors/purge': async (b) => {
      const hex = needPubkey(b.npub);
      if (b.ban !== false) {
        if (hex === policy.settings().owner) throw new InputError('自分はブロックできません');
        db.addBan('pubkey', hex, note(b.note));
        policy.reload();
        await new Promise((ok) => setTimeout(ok, 300)); // 受け付け済みの分が書き終わるのを待つ
      }
      await strfry.deleteAuthor(hex);
      policy.forget((x) => x.pubkey === hex);
      maintenance.measure();
      return { ok: true };
    },
  };

  return createServer(async (req, res) => {
    const send = (status, data, type = 'application/json; charset=utf-8', extra = {}) => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        ...extra,
      });
      res.end(Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data));
    };
    try {
      const auth = authorized(req);
      if (auth === 429) return send(429, { error: '失敗が続いたため、5 分ほど待ってください' });
      if (auth !== 200) return send(401, { error: 'パスワードが要ります' }, undefined, { 'WWW-Authenticate': 'Basic realm="Public Relay", charset="UTF-8"' });
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && Object.hasOwn(STATIC, path)) {
        const [file, type] = STATIC[path];
        return send(200, readFileSync(resolve(ROOT, 'public', file)), type);
      }
      const key = `${req.method} ${path}`;
      if (!Object.hasOwn(ROUTES, key)) return send(404, { error: 'not found' });
      if (req.method !== 'GET' && !sameOrigin(req)) return send(403, { error: '別のサイトからの操作は受け付けません' });
      send(200, await ROUTES[key](req.method === 'GET' ? {} : await body(req)));
    } catch (e) {
      if (!(e instanceof InputError)) log.error(e);
      if (!res.headersSent) send(e.status ?? 500, { error: e.message });
      else res.destroy();
    }
  });
}
