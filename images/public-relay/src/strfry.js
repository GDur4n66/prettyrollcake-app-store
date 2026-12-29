// strfry の設定ファイル・起動と見張り・コマンドの呼び出し
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { writeFileSync, renameSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), 'plugin.js');
const shq = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

/** 値は JSON の文字列として書く（strfry の設定は JSON と同じエスケープを読む） */
export function renderConf({ dbDir, port, plugin, settings: s }) {
  const v = JSON.stringify;
  return `# 自動で書き出したファイル。手で直しても上書きされます
db = ${v(`${dbDir}/`)}
relay {
    bind = "127.0.0.1"
    port = ${port}
    nofiles = 0
    realIpHeader = "x-real-ip"
    maxReqFilterSize = 50
    maxSubsPerConnection = 100
    auth {
        enabled = true
        serviceUrl = ${v(s.url)}
    }
    info {
        name = ${v(s.name)}
        description = ${v(s.description)}
        pubkey = ${v(s.owner)}
        contact = ${v(s.contact)}
        icon = ${v(s.icon)}
    }
    writePolicy {
        plugin = ${v(plugin)}
        timeoutSeconds = 10
    }
    logging {
        invalidEvents = false
    }
}
`;
}

export function createStrfry({ config, policy, log = console }) {
  const dbDir = join(config.dataDir, 'strfry-db');
  const confPath = join(config.dataDir, 'strfry.conf');
  const run = mkdtempSync(join(tmpdir(), 'public-relay-'));
  const sockPath = join(run, 'policy.sock');
  const env = { ...process.env, ...(config.strfryLibs ? { LD_LIBRARY_PATH: config.strfryLibs } : {}) };
  delete env.ADMIN_PASSWORD;
  mkdirSync(dbDir, { recursive: true });

  let child = null;
  let stopping = false;
  let startedAt = 0;
  let restarts = 0;
  let timer = null;
  let queue = Promise.resolve();

  const policyServer = createServer((c) => {
    c.on('error', () => {});
    createInterface({ input: c }).on('line', (line) => {
      let res;
      try {
        res = policy.handle(JSON.parse(line));
      } catch (e) {
        log.error(`判定に失敗: ${e.message}`);
        return c.destroy(); // strfry 側は「断る」になる
      }
      c.write(`${JSON.stringify(res)}\n`);
    }).on('error', () => {});
  });

  function writeConf() {
    // プラグインには strfry 用の LD_LIBRARY_PATH を渡さない
    const plugin = `exec env -u LD_LIBRARY_PATH ${shq(process.execPath)} ${shq(PLUGIN)} ${shq(sockPath)}`;
    writeFileSync(`${confPath}.tmp`, renderConf({ dbDir, port: config.strfryPort, plugin, settings: policy.settings() }));
    renameSync(`${confPath}.tmp`, confPath); // strfry は変更に気付いて読み直す
  }

  const args = (rest) => [`--config=${confPath}`, '--verbosity=WARNING', ...rest];

  function launch() {
    startedAt = Date.now();
    child = spawn(config.strfryBin, args(['relay']), { env, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', (e) => log.error(`strfry を起動できません: ${e.message}`));
    child.on('close', (code, signal) => {
      child = null;
      if (stopping) return;
      restarts = Date.now() - startedAt > 60000 ? 0 : restarts + 1;
      const wait = Math.min(1000 * 2 ** restarts, 30000);
      log.error(`strfry が止まりました（${signal ?? code}）。${wait / 1000} 秒後に起動し直します`);
      timer = setTimeout(launch, wait);
    });
  }

  /** strfry のコマンドは 1 つずつ動かす */
  function exclusive(fn) {
    const p = queue.then(fn);
    queue = p.catch(() => {});
    return p;
  }

  function cli(rest, onLine) {
    return new Promise((ok, ng) => {
      const p = spawn(config.strfryBin, args(rest), { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => void (err = (err + d).slice(-2000)));
      const lines = createInterface({ input: p.stdout });
      if (onLine) lines.on('line', onLine);
      p.on('error', ng);
      p.on('close', (code) => (code === 0 ? ok() : ng(new Error(`strfry ${rest[0]} に失敗: ${err.trim() || code}`))));
    });
  }

  return {
    async start() {
      writeConf();
      await new Promise((ok, ng) => policyServer.once('error', ng).listen(sockPath, ok));
      launch();
    },
    async stop() {
      stopping = true;
      clearTimeout(timer);
      if (child) {
        const c = child;
        await new Promise((ok) => {
          const t = setTimeout(() => c.kill('SIGKILL'), 5000);
          c.once('close', () => (clearTimeout(t), ok()));
          c.kill('SIGTERM');
        });
      }
      policyServer.close();
      rmSync(run, { recursive: true, force: true });
    },
    writeConf,
    running: () => child !== null && child.pid !== undefined,
    startedAt: () => startedAt,

    async scan(filter, onEvent) {
      await cli(['scan', JSON.stringify(filter)], (l) => l && onEvent(JSON.parse(l)));
    },
    deleteIds: (ids) => exclusive(async () => {
      for (let i = 0; i < ids.length; i += 500) await cli(['delete', `--filter=${JSON.stringify({ ids: ids.slice(i, i + 500) })}`]);
    }),
    deleteAuthor: (pubkey) => exclusive(() => cli(['delete', `--filter=${JSON.stringify({ authors: [pubkey] })}`])),

    /** 件数と使っている量。消した分は data.mdb に空きとして残り、使い回される */
    async stats() {
      const out = await new Promise((ok, ng) => execFile(config.mdbStatBin, ['-e', '-f', '-a', dbDir], { env, maxBuffer: 1 << 20 }, (e, o) => (e ? ng(e) : ok(o))));
      const num = (re) => {
        const m = out.match(re);
        if (!m) throw new Error('mdb_stat の出力が読めません');
        return Number(m[1]);
      };
      const page = num(/Page size: (\d+)/);
      return {
        events: num(/Status of rasgueadb_defaultDb__Event\n(?:.*\n){4}\s*Entries: (\d+)/),
        usedBytes: (num(/Number of pages used: (\d+)/) - num(/Free pages: (\d+)/)) * page,
        fileBytes: statSync(join(dbDir, 'data.mdb')).size,
      };
    },
  };
}
