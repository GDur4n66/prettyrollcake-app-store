// 起動に要る設定だけを環境変数（.env）から読む。運用の設定は DB に入れて画面で変える
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = readFileSync(resolve(ROOT, 'VERSION'), 'utf8').trim();

/** .env を読む。すでにある環境変数が優先 */
export function loadDotEnv(path = resolve(ROOT, '.env'), env = process.env) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const [k, v] of Object.entries(parseEnv(text))) if (env[k] === undefined) env[k] = v;
}

function port(env, name, def) {
  const n = Number(env[name] || def);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} はポート番号にしてください`);
  return n;
}

export function loadConfig(env = process.env) {
  const c = {
    dataDir: resolve(ROOT, env.DATA_DIR || 'data'),
    adminHost: env.ADMIN_HOST || '127.0.0.1',
    adminPort: port(env, 'ADMIN_PORT', 3850),
    adminPassword: env.ADMIN_PASSWORD || '',
    // 前にログインの関門（Umbrel の app_proxy）があるときだけ true にする
    adminNoPassword: env.ADMIN_NO_PASSWORD === 'true',
    relayHost: env.RELAY_HOST || '0.0.0.0',
    relayPort: port(env, 'RELAY_PORT', 3851),
    // Tor 専用の入口。0 なら開かない。ヘッダは一切信じない
    torPort: Number(env.TOR_PORT || 0),
    // 画面の案内に出すだけの値
    lanUrl: env.PUBLIC_LAN_URL || '',
    onion: /^[a-z2-7]{56}\.onion$/.test(env.ONION_HOST || '') ? env.ONION_HOST : '',
    containerName: env.CONTAINER_NAME || '',
    strfryBin: env.STRFRY_BIN || 'strfry',
    strfryLibs: env.STRFRY_LIBRARY_PATH || '',
    strfryPort: port(env, 'STRFRY_PORT', 7777),
    mdbStatBin: env.MDB_STAT_BIN || 'mdb_stat',
  };
  if (!c.adminPassword && !c.adminNoPassword) {
    throw new Error('ADMIN_PASSWORD（管理画面のパスワード、10 文字以上）を .env に書いてください');
  }
  if (c.adminPassword && c.adminPassword.length < 10) throw new Error('ADMIN_PASSWORD は 10 文字以上にしてください');
  return c;
}
