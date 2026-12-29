// 接続元の見分け方
import { BlockList, isIP } from 'node:net';

export const TOR_IP = '127.0.0.9'; // Tor から来た接続に付ける目印

const privateNets = new BlockList();
for (const [a, n] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16]]) privateNets.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) privateNets.addSubnet(a, n, 'ipv6');

export function normalizeIp(raw) {
  let s = String(raw ?? '').trim();
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  const m = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (m) s = m[1];
  return isIP(s) && !s.includes('%') ? s.toLowerCase() : null;
}

/** 家の中・Tailscale・Docker・Tor。後ろに何人いるか分からないので、1 人分として数えない */
export const isShared = (ip) => !isIP(ip) || privateNets.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/**
 * source: direct（ヘッダを使わない）・xff（X-Forwarded-For の右端）・cloudflare（CF-Connecting-IP）
 * ヘッダを信じるのは、すぐ隣（家の中・Tailscale・Docker）から来た接続のときだけ
 */
export function clientIp(remoteAddress, headers, source) {
  const remote = normalizeIp(remoteAddress);
  if (!remote) return '127.0.0.1';
  if (source === 'direct' || !isShared(remote)) return remote;
  const raw = source === 'cloudflare' ? headers['cf-connecting-ip'] : String(headers['x-forwarded-for'] ?? '').split(',').pop();
  return normalizeIp(raw) ?? remote;
}

/** 数える単位。IPv6 は 1 人が /64 を自由に使えるのでまとめる */
export function ipKey(ip) {
  if (isIP(ip) !== 6) return ip;
  // URL に通すと省略の形がそろう（"2001:db8:0:0::1" → "2001:db8::1"）
  const [head = '', tail] = new URL(`http://[${ip}]/`).hostname.slice(1, -1).split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const g = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${g.slice(0, 4).join(':')}::/64`;
}

/** 画面で入れた IP を、数える単位にそろえる。読めなければ null */
export function parseBanIp(input) {
  const ip = normalizeIp(String(input ?? '').trim().replace(/::\/64$/, '::'));
  return ip && ipKey(ip);
}
