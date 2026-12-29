// 画面で変える設定の初期値と確認
import { parsePubkey } from './bech32.js';

export class InputError extends Error {
  status = 400;
}

export const DEFAULTS = Object.freeze({
  mode: 'open', // open 誰でも / members 登録した人だけ / owner 自分だけ
  owner: '',
  name: 'My Nostr Relay',
  description: '',
  contact: '',
  icon: '',
  url: '',
  ipSource: 'direct',
  pubkeyPerMin: 30,
  ipPerMin: 60,
  maxConnPerIp: 20,
  maxConn: 1000,
  kindMode: 'all', // all / allow / deny
  kinds: '',
  words: [],
  retentionDays: 0,
  maxGb: 10,
});

/** "1,6,30000-39999" → [[1,1],[6,6],[30000,39999]] */
export function parseKinds(text) {
  return String(text).split(/[\s,、]+/).filter(Boolean).map((p) => {
    const m = p.match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
    const a = m && Number(m[1]);
    const b = m && Number(m[2] ?? m[1]);
    if (!m || a > 65535 || b > 65535 || a > b) throw new InputError(`kind として読めません: ${p}（例: 1, 6, 30000-39999）`);
    return [a, b];
  });
}

const oneOf = (list, label) => (v) => {
  if (!list.includes(v)) throw new InputError(`${label}の値が不正です`);
  return v;
};
const int = (min, max, label) => (v) => {
  const n = Number(v);
  if (v === '' || v === null || !Number.isInteger(n) || n < min || n > max) throw new InputError(`${label}は ${min}〜${max} の整数にしてください`);
  return n;
};
const text = (max, label) => (v) => {
  const s = String(v ?? '').trim();
  if (s.length > max) throw new InputError(`${label}は ${max} 文字までです`);
  return s;
};
const url = (protocols, label) => (v) => {
  const s = text(500, label)(v);
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new InputError(`${label}の形が正しくありません`);
  }
  if (!protocols.includes(u.protocol) || /[\s"<>]/.test(s)) throw new InputError(`${label}は ${protocols.map((p) => `${p}//`).join(' か ')} で始めてください`);
  return s;
};

const CHECK = {
  mode: oneOf(['open', 'members', 'owner'], '書き込める人'),
  owner: (v) => {
    if (!String(v ?? '').trim()) return '';
    const hex = parsePubkey(v);
    if (!hex) throw new InputError('あなたの npub が読めません');
    return hex;
  },
  name: (v) => {
    const s = text(60, '名前')(v);
    if (!s) throw new InputError('名前を入れてください');
    return s;
  },
  description: text(1000, '説明'),
  contact: text(200, '連絡先'),
  icon: url(['https:'], 'アイコンの URL'),
  url: url(['wss:', 'ws:'], '公開アドレス'),
  ipSource: oneOf(['direct', 'xff', 'cloudflare'], '接続元の見分け方'),
  pubkeyPerMin: int(1, 10000, '1 人あたりの投稿数'),
  ipPerMin: int(1, 10000, '1 つの IP あたりの投稿数'),
  maxConnPerIp: int(1, 10000, '1 つの IP あたりの接続数'),
  maxConn: int(10, 20000, '全体の接続数'),
  kindMode: oneOf(['all', 'allow', 'deny'], '投稿の種類'),
  kinds: (v) => parseKinds(v).map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(', '),
  words: (v) => {
    if (!Array.isArray(v)) throw new InputError('語句の形が不正です');
    const list = [...new Set(v.map((w) => String(w).trim()).filter(Boolean))];
    if (list.length > 500 || list.some((w) => w.length > 100)) throw new InputError('語句は 500 個まで、1 つ 100 文字までです');
    if (list.some((w) => [...w].length < 2)) throw new InputError('1 文字の語句は、ほとんどの投稿を拒否してしまうので登録できません');
    return list;
  },
  retentionDays: int(0, 36500, '保存する日数'),
  maxGb: int(1, 100000, '容量の上限'),
};

/** いまの設定に変更を重ねる。知らない項目や不正な値は InputError */
export function applyPatch(current, patch) {
  const next = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(CHECK, k)) throw new InputError(`知らない設定です: ${k}`);
    next[k] = CHECK[k](v);
  }
  if (next.mode === 'owner' && !next.owner) throw new InputError('「自分だけ」にするには、あなたの npub を入れてください');
  if (next.kindMode === 'allow' && !next.kinds) throw new InputError('受け付ける kind を 1 つ以上入れてください');
  return next;
}
