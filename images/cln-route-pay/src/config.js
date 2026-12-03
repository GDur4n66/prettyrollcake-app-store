// .env を読んで設定を作る（Docker なしで npm start / systemd から起動する前提）
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function loadDotEnv(path = resolve(ROOT, '.env')) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trimStart().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

function expand(p) {
  return p && p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : p;
}

export function loadConfig(env = process.env) {
  return {
    host: (env.HOST || '127.0.0.1').split(',').map((s) => s.trim()).filter(Boolean),
    port: Number(env.PORT || 3780),
    // CLN の lightning-rpc。経路の通知を受け取るためにソケットで話す（clnrest は使えない）
    clnRpcSocket: expand(env.CLN_RPC_SOCKET || '~/.lightning/bitcoin/lightning-rpc'),
    dbPath: expand(env.DB_PATH || resolve(ROOT, 'data/app.db')),
    passwordHash: env.ADMIN_PASSWORD_HASH || '',
    // 平文のパスワード（Umbrel の APP_PASSWORD など）。ハッシュが無いときだけ使う
    password: env.ADMIN_PASSWORD || '',
    cookieSecure: env.COOKIE_SECURE === 'true',
    sessionHours: Number(env.SESSION_HOURS || 12),
    // clnrest のアドレス。指定すると、ほかのアプリの送金も通知（WebSocket）から記録する
    clnrestUrl: (env.CLNREST_URL || '').replace(/\/$/, '') || null,
    // clnrest の証明書の CA。空なら CLN のソケットと同じフォルダの ca.pem（無ければ確かめない）
    clnrestCa: expand(env.CLNREST_CA || '') || null,
    // 確認用（regtest で http の偽 LNURL サーバーを使う）。本番では false のまま
    lnurlAllowHttp: env.LNURL_ALLOW_HTTP === 'true',
  };
}
