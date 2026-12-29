// 設定・ブロック・登録した人・削除した投稿・日ごとの件数（投稿そのものは strfry が持つ）
import { DatabaseSync } from 'node:sqlite';
import { DEFAULTS } from './settings.js';

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bans (type TEXT NOT NULL, value TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (type, value));
    CREATE TABLE IF NOT EXISTS members (pubkey TEXT PRIMARY KEY, note TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS removed (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, accepted INTEGER NOT NULL, rejected INTEGER NOT NULL);
  `);
  const now = () => Math.floor(Date.now() / 1000);
  const q = (sql) => db.prepare(sql);
  const s = {
    getSettings: q('SELECT json FROM settings WHERE id = 1'),
    setSettings: q('INSERT INTO settings VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json'),
    bans: q('SELECT * FROM bans ORDER BY created_at DESC, value'),
    addBan: q('INSERT INTO bans VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET note = excluded.note'),
    delBan: q('DELETE FROM bans WHERE type = ? AND value = ?'),
    members: q('SELECT * FROM members ORDER BY created_at DESC, pubkey'),
    addMember: q('INSERT INTO members VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET note = excluded.note'),
    delMember: q('DELETE FROM members WHERE pubkey = ?'),
    removed: q('SELECT 1 FROM removed WHERE id = ?'),
    addRemoved: q('INSERT OR IGNORE INTO removed VALUES (?, ?)'),
    count: q('INSERT INTO daily VALUES (?, ?, ?) ON CONFLICT (day) DO UPDATE SET accepted = accepted + excluded.accepted, rejected = rejected + excluded.rejected'),
    daily: q('SELECT * FROM daily ORDER BY day DESC LIMIT ?'),
  };
  return {
    settings: () => ({ ...DEFAULTS, ...JSON.parse(s.getSettings.get()?.json ?? '{}') }),
    saveSettings: (v) => void s.setSettings.run(JSON.stringify(v)),
    bans: () => s.bans.all(),
    addBan: (type, value, note = '') => void s.addBan.run(type, value, note, now()),
    delBan: (type, value) => void s.delBan.run(type, value),
    members: () => s.members.all(),
    addMember: (pubkey, note = '') => void s.addMember.run(pubkey, note, now()),
    delMember: (pubkey) => void s.delMember.run(pubkey),
    isRemoved: (id) => !!s.removed.get(id),
    addRemoved: (id) => void s.addRemoved.run(id, now()),
    count: (day, accepted, rejected) => void s.count.run(day, accepted, rejected),
    daily: (n) => s.daily.all(n),
    close: () => db.close(),
  };
}
