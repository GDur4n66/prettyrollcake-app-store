// NIP-19（npub・note・nprofile・nevent）と 64 桁の hex を読む
const CHARS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const expand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

function convert(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  for (const v of data) {
    acc = ((acc << from) | v) & 0xfffff;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & ((1 << to) - 1));
    }
  }
  if (pad) {
    if (bits) out.push((acc << (to - bits)) & ((1 << to) - 1));
  } else if (bits >= from || ((acc << (to - bits)) & ((1 << to) - 1))) return null;
  return out;
}

export function encode(hrp, hex) {
  const data = convert(Buffer.from(hex, 'hex'), 8, 5, true);
  const mod = polymod([...expand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const sum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...sum].map((v) => CHARS[v]).join('')}`;
}

function decode(str) {
  if (str !== str.toLowerCase() && str !== str.toUpperCase()) return null;
  const s = str.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (pos < 1 || pos + 7 > s.length || s.length > 2000) return null;
  const hrp = s.slice(0, pos);
  const data = [...s.slice(pos + 1)].map((c) => CHARS.indexOf(c));
  if (data.includes(-1) || polymod([...expand(hrp), ...data]) !== 1) return null;
  const bytes = convert(data.slice(0, -6), 5, 8, false);
  return bytes && { hrp, bytes: Buffer.from(bytes) };
}

/** @returns {{type:'pubkey'|'event'|'hex', hex:string}|null} hex は公開鍵か投稿 ID か区別できない */
export function parseId(input) {
  const s = String(input ?? '').trim().replace(/^nostr:/i, '');
  if (/^[0-9a-f]{64}$/i.test(s)) return { type: 'hex', hex: s.toLowerCase() };
  const d = decode(s);
  if (!d) return null;
  const type = { npub: 'pubkey', nprofile: 'pubkey', note: 'event', nevent: 'event' }[d.hrp];
  if (!type) return null;
  if (d.hrp === 'npub' || d.hrp === 'note') return d.bytes.length === 32 ? { type, hex: d.bytes.toString('hex') } : null;
  for (let i = 0; i + 2 <= d.bytes.length; i += 2 + d.bytes[i + 1]) {
    if (d.bytes[i] === 0 && d.bytes[i + 1] === 32 && i + 34 <= d.bytes.length) return { type, hex: d.bytes.subarray(i + 2, i + 34).toString('hex') };
  }
  return null;
}

export function parsePubkey(input) {
  const p = parseId(input);
  return p && p.type !== 'event' ? p.hex : null;
}
