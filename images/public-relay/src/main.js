import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadDotEnv, loadConfig, VERSION } from './config.js';
import { openDb } from './db.js';
import { createPolicy } from './policy.js';
import { createStrfry } from './strfry.js';
import { createMaintenance } from './maintenance.js';
import { createFront } from './front.js';
import { createAdmin } from './admin.js';

loadDotEnv();
let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
mkdirSync(config.dataDir, { recursive: true });

const db = openDb(join(config.dataDir, 'app.db'));
const policy = createPolicy({ db });
const strfry = createStrfry({ config, policy });
const maintenance = createMaintenance({ config, policy, strfry });
const front = createFront({ config, policy });
const admin = createAdmin({ config, db, policy, strfry, front, maintenance });

const listen = (server, port, host, label) =>
  new Promise((ok, ng) => server.once('error', ng).listen(port, host, () => (console.log(`${label}: ${host}:${port}`), ok())));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const s of [admin, front.server, front.torServer]) s.close();
  front.closeAll();
  admin.closeAllConnections();
  maintenance.stop();
  await strfry.stop();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

console.log(`public-relay ${VERSION}`);
await strfry.start();
await listen(front.server, config.relayPort, config.relayHost, 'リレー（公開側）');
if (config.torPort) await listen(front.torServer, config.torPort, config.relayHost, 'リレー（Tor 専用）');
await listen(admin, config.adminPort, config.adminHost, '管理画面');
maintenance.start();
