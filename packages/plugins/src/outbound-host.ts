/**
 * NFR-13 / NFR-17 / NFR-18：出站主机白名单校验。
 *
 * 关键教训（2026-11-05 评审实测）：用「字符串切分 + 正则前缀」判环回是可绕过的——
 * `http://user:pw@127.0.0.1`（userinfo 被当主机名）、`http://2130706433`、
 * `http://0x7f000001`（十进制 / 十六进制 IPv4）、`http://[::1]`（IPv6 字面量）
 * 共 9 个用例全部漏判。此处改为「先规范化再判等」：
 *
 *  1. 用 WHATWG URL 解析，主机名由解析器给出（自动处理 userinfo / 端口 / IPv6 括号）；
 *  2. IPv4 逐段还原为数值，再按私网 / 环回 / 链路本地 / 保留段判定，
 *     `2130706433`、`0x7f000001`、`127.1` 都会被归一成 127.0.0.1；
 *  3. IPv6 走展开比较，覆盖 `::1`、`0:0:0:0:0:0:0:1` 与 IPv4 映射地址；
 *  4. 域名侧只做后缀黑名单（`.internal` / `.local` / `.localhost` / `metadata.*`），
 *     真正的域名放行仍需 DNS 解析后逐 IP 复检（NFR-13 双重校验，M1 落地）。
 */

const BLOCKED_SUFFIXES = ['.internal', '.local', '.localhost', '.home.arpa'];
const BLOCKED_EXACT = new Set(['localhost', 'metadata', 'metadata.google.internal']);

function parseIpv4(hostname: string): number[] | null {
  // 支持点分四段，以及十进制 / 十六进制 / 八进制的整体或分段写法
  const parts = hostname.split('.');
  if (parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (p === '') return null;
    let v: number;
    if (/^0x[0-9a-f]+$/i.test(p)) v = Number.parseInt(p.slice(2), 16);
    else if (/^0[0-7]+$/.test(p)) v = Number.parseInt(p.slice(1), 8);
    else if (/^\d+$/.test(p)) v = Number.parseInt(p, 10);
    else return null;
    if (!Number.isSafeInteger(v) || v < 0) return null;
    nums.push(v);
  }
  if (nums.length === 0) return null;
  // 末段可承载剩余位（127.1 / 2130706433 的合法形态）
  const head = nums.slice(0, -1);
  const last = nums[nums.length - 1]!;
  if (head.some((n) => n > 255)) return null;
  const cap = 256 ** (4 - head.length);
  if (last >= cap) return null;
  const out = [...head];
  for (let i = head.length; i < 4; i += 1) {
    out.push(Math.floor(last / 256 ** (3 - i)) % 256);
  }
  return out;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === undefined || b === undefined) return true;
  if (a === 0) return true;                          // 0.0.0.0/8
  if (a === 127) return true;                        // 环回
  if (a === 10) return true;                         // 私网 A
  if (a === 172 && b >= 16 && b <= 31) return true;  // 私网 B
  if (a === 192 && b === 168) return true;           // 私网 C
  if (a === 169 && b === 254) return true;           // 链路本地（云元数据）
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a >= 224) return true;                         // 组播 + 保留
  return false;
}

function expandIpv6(hostname: string): string | null {
  const bare = hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!bare.includes(':')) return null;
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 && missing < 0) return null;
  const groups = halves.length === 2
    ? [...head, ...Array<string>(missing).fill('0'), ...tail]
    : head;
  if (groups.length !== 8) return null;
  return groups.map((g) => g.padStart(4, '0')).join(':');
}

function isBlockedIpv6(hostname: string): boolean {
  const full = expandIpv6(hostname);
  if (!full) return false;
  if (full === '0000:0000:0000:0000:0000:0000:0000:0001') return true; // ::1
  if (full === '0000:0000:0000:0000:0000:0000:0000:0000') return true; // ::
  if (/^0000:0000:0000:0000:0000:ffff:/.test(full)) {
    // IPv4 映射地址 ::ffff:a.b.c.d —— 取后 32 位按 IPv4 规则复判
    const g6 = Number.parseInt(full.slice(30, 34), 16);
    const g7 = Number.parseInt(full.slice(35, 39), 16);
    const ip4 = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    return isBlockedIpv4(ip4);
  }
  const first = Number.parseInt(full.slice(0, 2), 16);
  if (first >= 0xfc && first <= 0xfd) return true; // fc00::/7 唯一本地
  if (full.startsWith('fe80')) return true;        // fe80::/10 链路本地
  return false;
}

/** 返回 true 表示该主机被禁止（环回 / 私网 / 链路本地 / 保留 / 内网域名）。 */
export function isForbiddenOutboundHost(host: string): boolean {
  const raw = host.trim();
  if (raw === '') return true;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return true; // 解析不了就拒绝，不放行
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname === '') return true;

  if (BLOCKED_EXACT.has(hostname)) return true;
  if (BLOCKED_SUFFIXES.some((s) => hostname.endsWith(s))) return true;
  if (/^metadata\./.test(hostname)) return true;

  const ipv6 = expandIpv6(hostname);
  if (ipv6) return isBlockedIpv6(hostname);

  const ipv4 = parseIpv4(hostname);
  if (ipv4) return isBlockedIpv4(ipv4);

  return false;
}
