import { createServer } from 'node:http';
import { loadDotEnv, loadConfig } from './config.js';
import { createCln } from './cln.js';
import { openDb } from './db.js';
import { createLnurlClient } from './resolve.js';
import { createPayments } from './payments.js';
import { createApp } from './app.js';
import { hashPassword } from './auth.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createClnrestListener } from './clnrest-ws.js';
import { createWatcher } from './watcher.js';

loadDotEnv();
const config = loadConfig();
if (!config.passwordHash && config.password) {
  if (config.password.length < 10) {
    console.error('ADMIN_PASSWORD は 10 文字以上にしてください');
    process.exit(1);
  }
  config.passwordHash = hashPassword(config.password);
  config.password = '';
  delete process.env.ADMIN_PASSWORD;
}
if (!config.passwordHash) {
  console.error('ADMIN_PASSWORD_HASH が未設定です。npm run hash-password で作って .env に書いてください');
  process.exit(1);
}

const cln = createCln(config);
const db = openDb(config.dbPath);
const payments = createPayments({ cln, db, lnurl: createLnurlClient({ allowHttp: config.lnurlAllowHttp }) });

// ほかのアプリの送金の記録（CLNREST_URL があるときだけ）
const monitor = {
  enabled: !!config.clnrestUrl,
  listener: null,
  watcher: null,
  status() {
    if (!this.enabled) return { enabled: false };
    return { enabled: true, ...(this.listener?.status() ?? { connected: false, error: 'CLN の接続を待っています' }), ...(this.watcher?.stats() ?? {}) };
  },
};

async function startMonitor(ownId) {
  const ca = config.clnrestCa ?? (existsSync(join(dirname(config.clnRpcSocket), 'ca.pem')) ? join(dirname(config.clnRpcSocket), 'ca.pem') : null);
  // 通知を受け取るだけのルーン。無ければ作って保存する
  let rune = db.getSetting('clnrest_rune');
  const newRune = async () => {
    const r = await cln.call('createrune', { restrictions: [['method=listclnrest-notifications']] });
    db.setSetting('clnrest_rune', r.rune);
    console.log(`clnrest の通知用ルーンを作りました（ID ${r.unique_id}、listclnrest-notifications だけ）`);
    return r.rune;
  };
  if (!rune) rune = await newRune();
  monitor.watcher = createWatcher({ cln, db, ownId });
  let remade = 0;
  const listen = (r) => {
    const l = createClnrestListener({ url: config.clnrestUrl, rune: r, caCert: ca });
    l.on('notification', (n) => monitor.watcher.handle(n));
    l.on('connected', () => console.log(`clnrest に接続しました（${config.clnrestUrl}）。ほかのアプリの送金も記録します`));
    l.on('disconnected', (why) => console.error(`clnrest との接続が切れました: ${why}`));
    monitor.listener = l;
    l.start();
    // ルーンが通らない（無効化された・別のノードのもの）ときは 1 度だけ作り直す
    const check = setInterval(async () => {
      const st = l.status();
      if (!st.connected && /ルーン|rune|Not authorized|Invalid/i.test(st.error ?? '') && remade < 1) {
        remade += 1;
        clearInterval(check);
        l.stop();
        try {
          listen(await newRune());
        } catch (e) {
          console.error(`ルーンを作り直せません: ${e.message}`);
        }
      }
    }, 10000);
  };
  listen(rune);
}

const handler = createApp({ config, cln, db, payments, monitor });

for (const host of config.host) {
  createServer(handler).listen(config.port, host, () => {
    console.log(`cln-route-pay: http://${host.includes(':') ? `[${host}]` : host}:${config.port}/`);
  });
}

cln
  .getInfo()
  .then(async (i) => {
    console.log(`CLN に接続: ${i.alias} (${i.version}, ${i.network}) ソケット ${config.clnRpcSocket}`);
    await payments.reconcileAll();
    if (monitor.enabled) await startMonitor(i.id).catch((e) => console.error(`ほかのアプリの送金の記録を始められません: ${e.message}`));
  })
  .catch((e) => console.error(`CLN に接続できません（画面を開いたときに再試行します）: ${e.message}`));

const stop = () => process.exit(0);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
