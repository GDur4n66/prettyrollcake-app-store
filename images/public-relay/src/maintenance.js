// 容量の見張りと、保存期間を過ぎた投稿の削除
import { statfs } from 'node:fs/promises';
import { isReplaceable } from './policy.js';

const GB = 1e9;
const MIN_FREE = 2 * GB; // ディスクの空きがこれを切ったら、設定に関係なく受け付けを止める

export function createMaintenance({ config, policy, strfry, log = console, now = Date.now, minFree = MIN_FREE }) {
  let stats = null;
  let sweeping = false;
  let lastSweep = null;
  const timers = [];

  async function measure() {
    try {
      const [st, fs] = await Promise.all([strfry.stats(), statfs(config.dataDir)]);
      const diskFree = fs.bavail * fs.bsize;
      const max = policy.settings().maxGb * GB;
      // 空きが少なくても、ファイルの中の空きに書けるうちは増えないが、余裕を見て止める
      const full = st.usedBytes >= max ? `容量の上限 ${policy.settings().maxGb} GB に達した` : diskFree < minFree ? 'ディスクの空きが 2 GB を切った' : null;
      if (full !== policy.storageFull()) (full ? log.warn : log.info)(full ? `受け付けを止めます: ${full}` : '受け付けを再開します');
      policy.setStorageFull(full);
      stats = { ...st, diskFree, maxBytes: max, full, at: now() };
    } catch (e) {
      log.error(`容量を調べられません: ${e.message}`);
    }
    return stats;
  }

  /** 保存期間を過ぎた投稿を消す。プロフィールなど（最新だけ残る種類）と自分の投稿は残す */
  async function sweep() {
    const { retentionDays, owner } = policy.settings();
    if (!retentionDays || sweeping) return null;
    sweeping = true;
    try {
      const ids = [];
      await strfry.scan({ until: Math.floor(now() / 1000) - retentionDays * 86400 }, (ev) => {
        if (!isReplaceable(ev.kind) && ev.pubkey !== owner) ids.push(ev.id);
      });
      if (ids.length) {
        await strfry.deleteIds(ids);
        const gone = new Set(ids);
        policy.forget((x) => gone.has(x.id));
        log.info(`保存期間を過ぎた投稿を ${ids.length} 件消しました`);
      }
      lastSweep = { at: now(), deleted: ids.length };
      await measure();
      return ids.length;
    } catch (e) {
      log.error(`古い投稿を消せません: ${e.message}`);
      return null;
    } finally {
      sweeping = false;
    }
  }

  return {
    measure,
    sweep,
    status: () => ({ stats, lastSweep, sweeping }),
    start() {
      timers.push(setTimeout(measure, 2000), setInterval(measure, 30_000));
      timers.push(setTimeout(sweep, 60_000), setInterval(sweep, 6 * 3600_000), setInterval(() => policy.flush(), 60_000));
    },
    stop() {
      for (const t of timers) clearTimeout(t);
      policy.flush();
    },
  };
}
