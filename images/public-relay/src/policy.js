// 投稿を受け付けるかどうかの判定。strfry が、署名を確かめたあとの投稿を 1 件ずつ聞いてくる
import { parseKinds } from './settings.js';
import { ipKey, isShared, TOR_IP } from './ip.js';

const RECENT = 200;
const SHARED_FACTOR = 10; // 後ろに何人いるか分からない接続元（Tor など）は上限を 10 倍にする
const fold = (s) => s.normalize('NFKC').toLowerCase();

export const isEphemeral = (k) => k >= 20000 && k < 30000;
/** プロフィール・フォロー・リレー一覧・記事など、最新の 1 つだけが残るもの。保存期間で消さない */
export const isReplaceable = (k) => k === 0 || k === 3 || (k >= 10000 && k < 20000) || (k >= 30000 && k < 40000);

class Counter {
  #map = new Map();
  #minute = 0;
  add(key, now) {
    const m = Math.floor(now / 60000);
    if (m !== this.#minute) {
      this.#minute = m;
      this.#map.clear();
    }
    const n = (this.#map.get(key) ?? 0) + 1;
    this.#map.set(key, n);
    return n;
  }
}

export function createPolicy({ db, now = Date.now }) {
  let s;
  let kinds;
  let words;
  let members;
  let banned;
  let storageFull = null; // 満杯のときの理由
  const byPubkey = new Counter();
  const byIp = new Counter();
  const accepted = [];
  const rejected = [];
  const pending = { accepted: 0, rejected: 0 };

  function reload() {
    s = db.settings();
    kinds = parseKinds(s.kinds);
    words = s.words.map((w) => [w, fold(w)]);
    members = new Set(db.members().map((m) => m.pubkey));
    banned = { pubkey: new Set(), ip: new Set() };
    for (const b of db.bans()) banned[b.type]?.add(b.value);
  }
  reload();

  /** 受け付けるなら null、断るなら [相手に返す英語, 画面に出す日本語] */
  function judge(ev, ip) {
    if (storageFull && ev.kind !== 5) return ['error: relay storage is full', `保存を止めている（${storageFull}）`];
    if (db.isRemoved(ev.id)) return ['blocked: removed by the relay operator', '管理者が削除した投稿'];
    if (s.owner && ev.pubkey === s.owner) return null;
    if (banned.pubkey.has(ev.pubkey)) return ['blocked: you are banned from this relay', 'ブロック中の人'];
    if (banned.ip.has(ipKey(ip))) return ['blocked: you are banned from this relay', 'ブロック中の IP'];
    if (s.mode === 'owner') return ['restricted: only the owner can write to this relay', '自分だけの設定'];
    if (s.mode === 'members' && !members.has(ev.pubkey)) return ['restricted: only registered users can write to this relay', '登録していない人'];
    if (s.kindMode !== 'all') {
      const listed = kinds.some(([a, b]) => ev.kind >= a && ev.kind <= b);
      if (listed !== (s.kindMode === 'allow')) return [`blocked: kind ${ev.kind} is not accepted`, `受け付けない種類（kind ${ev.kind}）`];
    }
    if (s.retentionDays && !isReplaceable(ev.kind) && ev.created_at < now() / 1000 - s.retentionDays * 86400) {
      return ['invalid: event is older than the retention period of this relay', '保存期間より古い'];
    }
    if (words.length) {
      const text = fold(ev.content);
      const hit = words.find(([, w]) => text.includes(w));
      if (hit) return ['blocked: content is not accepted', `拒否する語句「${hit[0]}」`];
    }
    const t = now();
    if (byPubkey.add(ev.pubkey, t) > s.pubkeyPerMin) return ['rate-limited: slow down', '投稿が多すぎる（人）'];
    if (byIp.add(ipKey(ip), t) > s.ipPerMin * (isShared(ip) ? SHARED_FACTOR : 1)) return ['rate-limited: slow down', '投稿が多すぎる（IP）'];
    return null;
  }

  function push(list, item) {
    list.unshift(item);
    if (list.length > RECENT) list.pop();
  }

  return {
    reload,
    settings: () => s,
    isIpBanned: (ip) => banned.ip.has(ipKey(ip)),
    setStorageFull: (reason) => void (storageFull = reason),
    storageFull: () => storageFull,
    /** strfry からの 1 件（プラグインの入力）に答える */
    handle(req) {
      const ev = req.event;
      const ip = String(req.sourceInfo ?? '');
      const no = judge(ev, ip);
      const item = { id: ev.id, pubkey: ev.pubkey, kind: ev.kind, content: ev.content.slice(0, 500), createdAt: ev.created_at, at: Math.floor(now() / 1000), ip: ip === TOR_IP ? 'Tor' : ip };
      if (no) {
        pending.rejected++;
        push(rejected, { ...item, reason: no[1] });
        return { id: ev.id, action: 'reject', msg: no[0] };
      }
      pending.accepted++;
      if (!isEphemeral(ev.kind)) push(accepted, item);
      return { id: ev.id, action: 'accept' };
    },
    recent: () => ({ accepted, rejected }),
    /** 消した投稿を「最近の投稿」からも外す */
    forget(match) {
      for (let i = accepted.length - 1; i >= 0; i--) if (match(accepted[i])) accepted.splice(i, 1);
    },
    flush() {
      if (!pending.accepted && !pending.rejected) return;
      db.count(new Date(now()).toLocaleDateString('sv-SE'), pending.accepted, pending.rejected);
      pending.accepted = pending.rejected = 0;
    },
  };
}
