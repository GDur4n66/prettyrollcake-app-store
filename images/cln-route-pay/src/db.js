// 送金の記録（試した経路と生のログを含む）
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const COLS = [
  'created_at', 'finished_at', 'status', 'input', 'kind', 'target', 'destination', 'description', 'comment',
  'amount_msat', 'amount_sent_msat', 'fee_msat', 'max_fee_msat', 'payment_hash', 'preimage', 'bolt11', 'error',
  'warnings', 'trace',
];
const JSON_COLS = new Set(['warnings', 'trace']);

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,            -- pending / complete / failed / unknown
      input TEXT NOT NULL,
      kind TEXT NOT NULL,              -- bolt11 / offer / bip353 / lnurl / external（ほかのアプリの送金）
      target TEXT,                     -- 画面に出す宛先（アドレスなど）
      destination TEXT,                -- 受取人のノード ID（分かれば）
      description TEXT,
      comment TEXT,
      amount_msat INTEGER,
      amount_sent_msat INTEGER,
      fee_msat INTEGER,
      max_fee_msat INTEGER,
      payment_hash TEXT,
      preimage TEXT,
      bolt11 TEXT,
      error TEXT,
      warnings TEXT NOT NULL DEFAULT '[]',
      trace TEXT NOT NULL DEFAULT '{"attempts":[],"pendingRoutes":[],"log":[]}'
    );
    CREATE INDEX IF NOT EXISTS payments_hash ON payments(payment_hash);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);

  const fromRow = (r) => {
    if (!r) return null;
    const o = { id: Number(r.id) };
    for (const c of COLS) o[c] = JSON_COLS.has(c) ? JSON.parse(r[c] ?? 'null') : r[c] ?? null;
    for (const c of ['amount_msat', 'amount_sent_msat', 'fee_msat', 'max_fee_msat']) if (o[c] !== null) o[c] = Number(o[c]);
    return o;
  };
  const toVal = (c, v) => (v === undefined ? null : JSON_COLS.has(c) ? JSON.stringify(v) : v);

  const q = {
    get: db.prepare('SELECT * FROM payments WHERE id = ?'),
    list: db.prepare(
      `SELECT id, created_at, finished_at, status, kind, target, destination, description, amount_msat, amount_sent_msat, fee_msat, error,
              json_array_length(json_extract(trace, '$.attempts')) AS attempts
         FROM payments ORDER BY id DESC LIMIT ? OFFSET ?`,
    ),
    unfinished: db.prepare("SELECT * FROM payments WHERE status IN ('pending', 'unknown')"),
    ownByHash: db.prepare("SELECT 1 FROM payments WHERE payment_hash = ? AND kind != 'external' LIMIT 1"),
    externalByHash: db.prepare("SELECT * FROM payments WHERE payment_hash = ? AND kind = 'external' ORDER BY id DESC LIMIT 1"),
    getSetting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    withAbandoned: db.prepare(`SELECT id FROM payments WHERE trace LIKE '%"status":"abandoned"%' AND trace NOT LIKE '%"laterStatus"%' ORDER BY id DESC LIMIT 50`),
  };

  return {
    close: () => db.close(),
    insert(p) {
      const cols = COLS.filter((c) => p[c] !== undefined);
      const r = db
        .prepare(`INSERT INTO payments (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map((c) => toVal(c, p[c])));
      return Number(r.lastInsertRowid);
    },
    update(id, p) {
      const cols = COLS.filter((c) => p[c] !== undefined);
      if (!cols.length) return;
      db.prepare(`UPDATE payments SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => toVal(c, p[c])), id);
    },
    get: (id) => fromRow(q.get.get(id)),
    list: (limit = 100, offset = 0) =>
      q.list.all(limit, offset).map((r) => ({
        id: Number(r.id),
        createdAt: r.created_at,
        finishedAt: r.finished_at,
        status: r.status,
        kind: r.kind,
        target: r.target,
        destination: r.destination,
        description: r.description,
        amountMsat: r.amount_msat === null ? null : Number(r.amount_msat),
        amountSentMsat: r.amount_sent_msat === null ? null : Number(r.amount_sent_msat),
        feeMsat: r.fee_msat === null ? null : Number(r.fee_msat),
        error: r.error,
        attempts: Number(r.attempts ?? 0),
      })),
    unfinished: () => q.unfinished.all().map(fromRow),
    /** このアプリから払った送金の hash か */
    isOwnHash: (hash) => !!q.ownByHash.get(hash),
    /** ほかのアプリの送金の記録（同じ hash の最新） */
    externalByHash: (hash) => fromRow(q.externalByHash.get(hash)),
    getSetting: (key) => q.getSetting.get(key)?.value ?? null,
    setSetting: (key, value) => q.setSetting.run(key, String(value)),
    withAbandoned: () => q.withAbandoned.all().map((r) => ({ id: Number(r.id) })),
  };
}
