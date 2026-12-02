import { createServer } from 'node:http';
import { loadDotEnv, loadConfig } from './config.js';
import { createCln } from './cln.js';
import { openDb } from './db.js';
import { createLnurlClient } from './resolve.js';
import { createPayments } from './payments.js';
import { createApp } from './app.js';
import { hashPassword } from './auth.js';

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
const handler = createApp({ config, cln, db, payments });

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
  })
  .catch((e) => console.error(`CLN に接続できません（画面を開いたときに再試行します）: ${e.message}`));

const stop = () => process.exit(0);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
