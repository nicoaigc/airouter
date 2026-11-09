/**
 * NFR-13 的第二重：**出站时的 DNS 解析后逐 IP 校验 + 连接绑定**（M1 落地）。
 *
 * 为什么必须有第二重，光有 `checkUpstreamUrl` 不够：
 *
 * 静态判定看的是**字符串**，而真正建立连接时看的是**IP**。两者之间
 * 隔了一次 DNS 解析，攻击面就在这里：
 *
 *   1. 用户/攻击者填 `https://evil.example.com`（字符串完全合法）
 *   2. 该域名 TTL=0，第一次解析返回公网 IP（通过校验）
 *   3. 紧接着真实连接时再解析一次，返回 `127.0.0.1` 或 `169.254.169.254`
 *   4. 于是「校验的是公网、连的是内网」—— 这就是 DNS rebinding
 *
 * 只"校验一次再 fetch"是**没用的**：fetch 内部会自己再解析一次。
 * 所以必须做到三件事：
 *
 *   ① 我们自己解析一次，逐 IP 校验（这里）
 *   ② 把**已校验的那个 IP** 直接交给连接层，禁止它再解析（buildPinnedAgent）
 *   ③ 保留原 Host 头（否则 TLS SNI 与证书校验会失败）
 *
 * ②是核心：只有"校验的对象"和"连接的对象"是同一个 IP，校验才有意义。
 *
 * ── 关于 `AIROUTER_ALLOW_LOOPBACK_UPSTREAM` ──
 * 测试要用本机 mock 上游，字面量 127.0.0.1 需要放行。但**域名解析到
 * 环回地址必须一律拒绝**，即使开了这个开关 —— 否则一个指向 localhost
 * 的公网域名就能绕过整道防线。这个区别是本文件最容易被写错的地方：
 * "允许本机地址"不等于"允许任何东西变成本机地址"。
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, type Dispatcher } from 'undici';

export type DnsRejectReason =
  | 'dns_failed'
  | 'no_address'
  | 'resolves_to_private'
  | 'resolves_to_loopback';

export interface DnsCheckResult {
  ok: boolean;
  reason?: DnsRejectReason;
  /** 通过校验的地址，connection 必须用它 */
  address?: string;
  family?: 4 | 6;
  /** 全部解析结果，供日志排查（不含敏感信息） */
  all?: string[];
  /** 给人看的说明，**不得包含密钥** */
  detail?: string;
}

/**
 * 判定一个**已解析的 IP 字面量**是否属于禁止段。
 *
 * 注意这里接收的是 IP，不是域名。域名必须先解析成 IP 才能对号入座 ——
 * 这正是"静态正则不够"的原因：正则只能匹配字符串形状，
 * 而 `evil.example.com` 的形状和 `api.openai.com` 没有任何区别。
 */
export function isForbiddenIp(ip: string): { forbidden: boolean; loopback: boolean } {
  const v = isIP(ip);

  if (v === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts as [number, number, number, number];

    // 回环
    if (a === 127) return { forbidden: true, loopback: true };
    // 0.0.0.0/8：部分系统上等价 localhost
    if (a === 0) return { forbidden: true, loopback: false };
    // 私有段
    if (a === 10) return { forbidden: true, loopback: false };
    if (a === 192 && b === 168) return { forbidden: true, loopback: false };
    if (a === 172 && b >= 16 && b <= 31) return { forbidden: true, loopback: false };
    // 链路本地（含云元数据 169.254.169.254）
    if (a === 169 && b === 254) return { forbidden: true, loopback: false };
    // CGNAT 100.64/10
    if (a === 100 && b >= 64 && b <= 127) return { forbidden: true, loopback: false };
    // 广播与保留
    if (a === 255) return { forbidden: true, loopback: false };
    // 224/4 组播、240/4 保留
    if (a >= 224) return { forbidden: true, loopback: false };

    return { forbidden: false, loopback: false };
  }

  if (v === 6) {
    const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');

    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') {
      return { forbidden: true, loopback: true };
    }
    if (lower === '::' || lower === '0:0:0:0:0:0:0:0') {
      return { forbidden: true, loopback: false };
    }
    // IPv4 映射（::ffff:127.0.0.1）：解开后按 IPv4 再判一次，
    // 否则一个映射地址就能绕过上面所有 IPv4 规则
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isForbiddenIp(mapped[1]!);

    // 链路本地 fe80::/10
    if (/^fe[89ab][0-9a-f]:/.test(lower)) return { forbidden: true, loopback: false };
    // 唯一本地 fc00::/7
    if (/^f[cd][0-9a-f]{2}:/.test(lower)) return { forbidden: true, loopback: false };
    // 组播 ff00::/8
    if (/^ff[0-9a-f]{2}:/.test(lower)) return { forbidden: true, loopback: false };

    return { forbidden: false, loopback: false };
  }

  // 既不是 IPv4 也不是 IPv6：不应该走到这里，保守拒绝
  return { forbidden: true, loopback: false };
}

function loopbackLiteralAllowed(): boolean {
  return process.env.AIROUTER_ALLOW_LOOPBACK_UPSTREAM === '1';
}

/**
 * 解析并校验。**必须 await 后再建立连接**，且连接要用返回的 address。
 *
 * `allowLiteralLoopback` 的语义严格限定为：「上游 base_url 的字面量本身
 * 就是 127.0.0.1 / ::1」。此时跳过 DNS（本来也不需要），
 * 但**域名解析出的环回地址永远拒绝**。
 */
export async function resolveAndCheck(
  hostname: string,
  opts: { allowLiteralLoopback?: boolean; lookupImpl?: typeof dnsLookup } = {},
): Promise<DnsCheckResult> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');

  /* ── 情况 1：字面量 IP（不需要 DNS）── */
  if (isIP(host) !== 0) {
    const { forbidden, loopback } = isForbiddenIp(host);

    if (loopback) {
      /**
       * 字面量回环：只有在显式开关打开时放行。
       *
       * 这是唯一允许走到环回的场景，因为使用者是**刻意**填了 127.0.0.1
       * （本机 mock 上游）。这与"域名解析到环回"是两件完全不同的事。
       */
      if (opts.allowLiteralLoopback ?? loopbackLiteralAllowed()) {
        return { ok: true, address: host, family: isIP(host) === 4 ? 4 : 6, all: [host] };
      }
      return {
        ok: false,
        reason: 'resolves_to_loopback',
        all: [host],
        detail: 'literal loopback address is not allowed',
      };
    }

    if (forbidden) {
      return {
        ok: false,
        reason: 'resolves_to_private',
        all: [host],
        detail: 'literal address is in a private/reserved range',
      };
    }
    return { ok: true, address: host, family: isIP(host) === 4 ? 4 : 6, all: [host] };
  }

  /* ── 情况 2：域名，必须解析 ── */
  const doLookup = opts.lookupImpl ?? dnsLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    // all:true 拿到全部记录 —— 只校验第一条是典型的漏洞：
    // 攻击者把内网地址放在第二条即可绕过
    records = await doLookup(host, { all: true, verbatim: true });
  } catch (err) {
    return {
      ok: false,
      reason: 'dns_failed',
      detail: `dns lookup failed: ${(err as Error).message.slice(0, 120)}`,
    };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, reason: 'no_address', detail: 'dns returned no address' };
  }

  const all = records.map((r) => r.address);

  /**
   * **逐条**校验，有一条不合格就整体拒绝。
   *
   * 不能"选一条合格的用"：DNS 轮询会让同一次请求的后续连接落到别的 IP 上，
   * 而且"这个域名能解析到内网"本身就是不该被信任的信号。
   * 严格拒绝比挑着用安全得多，代价是配置了混合解析的合法域名会被拦 ——
   * 那种情况极少，且拦下来会给出明确原因，比漏过去好。
   */
  for (const r of records) {
    const { forbidden, loopback } = isForbiddenIp(r.address);
    if (loopback) {
      return {
        ok: false,
        reason: 'resolves_to_loopback',
        all,
        detail: `hostname resolves to loopback ${r.address} — DNS rebinding suspected`,
      };
    }
    if (forbidden) {
      return {
        ok: false,
        reason: 'resolves_to_private',
        all,
        detail: `hostname resolves to private address ${r.address}`,
      };
    }
  }

  const first = records[0]!;
  return {
    ok: true,
    address: first.address,
    family: first.family === 6 ? 6 : 4,
    all,
  };
}

/**
 * 构造一个**把连接目标钉死在指定 IP** 的 undici Agent。
 *
 * 这是 NFR-13 的最后一环，也是最容易被忽略的一环：
 * 即使我们校验了 IP，如果交给 fetch 自己解析，它会**重新解析一次**，
 * 于是校验和连接看到的可能是不同的地址，rebinding 照样成立。
 *
 * `connect.lookup` 覆盖掉默认解析器，直接返回我们校验过的那个地址。
 * TLS 的 SNI 仍用原 hostname（由 undici 按 URL 传入），所以证书校验正常 ——
 * 只有"DNS 查什么"被替换了。
 *
 * 超时与连接数刻意设得保守：上游是外部服务，一个挂住的上游
 * 不该把连接池占满（这会让"整个网关卡住"，见 fetch.ts 头注释）。
 *
 * 注意：调用方**不要直接用这个函数**，用下面的 `getPinnedAgent`。
 * 30 min 长稳压测抓到过一个真实缺陷：每次请求都 new 一个 Agent 且从不关闭，
 * 85 秒后句柄耗尽，之后所有请求变成 `network` 失败、rss 涨到 1 GB。
 * 这里保留"新建"的纯函数语义，复用与生命周期由池统一管理。
 */
/**
 * 判定 pinned lookup 该回调什么形态 —— 这是 `ERR_INVALID_IP_ADDRESS` 事故的核心。
 *
 * 单独抽成纯函数，只为一个理由：**它必须能被直接单测**。
 * 之前把这段判断内联在 `new Agent({connect:{lookup}})` 里，测试要么去反射
 * undici 内部结构（等于没测），要么就得真连一个域名（单测跑不动）。
 * 结果这段代码从未被覆盖，bug 一路藏到真实域名上才暴露。
 *
 * 约定：undici 传 `options.all === true` 时要**数组** `[{ address, family }]`；
 * 否则要单个地址 + family。
 */
export function pinnedLookupResult(
  address: string,
  family: 4 | 6,
  options: { all?: boolean } | undefined,
): Array<{ address: string; family: number }> | string {
  return options?.all ? [{ address, family }] : address;
}

export function buildPinnedAgent(opts: {
  address: string;
  family: 4 | 6;
  timeoutMs?: number;
  connections?: number;
}): Dispatcher {
  const pinned = opts.address;
  const pinnedFamily = opts.family;
  return new Agent({
    // NFR-04 的规模是 20 并发流式连接；留一档余量，避免请求全排在连接池里等
    connections: opts.connections ?? 32,
    connect: {
      timeout: opts.timeoutMs ?? 5_000,
      /**
       * 覆盖 DNS：无论调用方请求哪个主机名，都返回已校验的 IP。
       *
       * 必须用 callback 形式并且**只回调一次** —— 回调两次会让
       * undici 的连接状态机错乱，表现为随机 ECONNRESET，
       * 而不是报错，极难定位。
       *
       * ── 必须按 `options.all` 分流（真实事故）──
       * undici 实际传入 `{ hints: 0, all: true }`，此时它要求回调
       * **数组**。旧实现固定回调单个 `(null, ip, family)`，undici 抛
       * `ERR_INVALID_IP_ADDRESS` → fetch TypeError → 被 fetch.ts 归类成
       * `network` → 对外只剩一片 `all_failed` 503，真实原因被完全掩盖。
       *
       * 为什么 43 万请求压测没抓到：压测与单测的 mock 上游都是 `127.0.0.1`
       * 字面量 IP，undici 对字面量 IP **不走 lookup**，这段代码从未执行。
       * **只有真实域名才会触发。** 形态判定见 `pinnedLookupResult`。
       */
      lookup: (_hostname: string, lookupOptions: { all?: boolean }, callback: (...a: never[]) => void) => {
        const result = pinnedLookupResult(pinned, pinnedFamily, lookupOptions);
        (callback as unknown as (...args: unknown[]) => void)(null, result, pinnedFamily);
      },
    },
  });
}

/* ── pinned Agent 共享池（NFR-04 无连接泄漏）────────────────── */

/**
 * 池的 key 必须包含**已校验的 IP**：Agent 的 `connect.lookup` 把连接钉死在
 * 某个地址上，两个不同 IP 共用一个 Agent 等于把请求发到错误的地址，
 * 也等于绕过了逐 IP 校验的意义。timeout/connections 也进 key，
 * 否则先创建的 Agent 会让后请求误用别人的超时预算。
 */
const PINNED_POOL_MAX = 64;
const pinnedPool = new Map<string, Dispatcher>();

function pinnedKey(opts: {
  address: string; family: 4 | 6; timeoutMs?: number; connections?: number;
}): string {
  return [
    opts.family, opts.address,
    opts.timeoutMs ?? 5_000,
    opts.connections ?? 32,
  ].join('|');
}

/**
 * 取（或创建）一个可复用的 pinned Agent。
 *
 * 语义边界：`resolveAndCheck` 仍然**每次出站都执行**，所以 NFR-13 的
 * 「逐 IP 复检 + 防 rebinding」没有因为复用而被弱化；复用的只是
 * 「已经按某个已校验 IP 建好的连接池」。
 *
 * LRU 上限防止配置了大量不同上游时池无限增长；淘汰时主动 close，
 * 避免把泄漏挪到池外。
 */
export function getPinnedAgent(opts: {
  address: string;
  family: 4 | 6;
  timeoutMs?: number;
  connections?: number;
}): Dispatcher {
  const key = pinnedKey(opts);
  const hit = pinnedPool.get(key);
  if (hit) {
    // Map 保持插入顺序：删了再插即把这一项移到最新
    pinnedPool.delete(key);
    pinnedPool.set(key, hit);
    return hit;
  }

  const agent = buildPinnedAgent(opts);
  pinnedPool.set(key, agent);

  if (pinnedPool.size > PINNED_POOL_MAX) {
    const oldestKey = pinnedPool.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = pinnedPool.get(oldestKey);
      pinnedPool.delete(oldestKey);
      // close 是异步的，但淘汰路径不能阻塞当前请求；失败也不能影响新请求
      void oldest?.close().catch(() => {});
    }
  }
  return agent;
}

/** 当前池内 Agent 数。用于回归断言「重复调用不会涨」。 */
export function pinnedAgentPoolSize(): number {
  return pinnedPool.size;
}

/** 显式清理（优雅关闭 / 测试隔离）。进程直接退出时由 OS 回收 socket 即可。 */
export async function closePinnedAgents(): Promise<void> {
  const all = [...pinnedPool.values()];
  pinnedPool.clear();
  await Promise.all(all.map((d) => d.close().catch(() => {})));
}

/**
 * 一次性完成「校验 + 构造 pinned dispatcher」。
 *
 * 调用方拿到 dispatcher 后，必须用 `fetch(url, { dispatcher })`
 * 或 `request(url, { dispatcher })`，**不能丢掉它** ——
 * 丢掉就等于退回"让 fetch 自己解析"，这一整道防线白做。
 */
export async function prepareSecureDispatcher(
  baseUrl: string,
  opts: {
    allowLiteralLoopback?: boolean;
    lookupImpl?: typeof dnsLookup;
    timeoutMs?: number;
  } = {},
): Promise<{ ok: true; dispatcher: Dispatcher; address: string } | { ok: false; result: DnsCheckResult }> {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { ok: false, result: { ok: false, reason: 'dns_failed', detail: 'invalid url' } };
  }

  const resolved = await resolveAndCheck(url.hostname, opts);
  if (!resolved.ok || !resolved.address || !resolved.family) {
    return { ok: false, result: resolved };
  }

  return {
    ok: true,
    address: resolved.address,
    // 复用共享池，而不是每次请求 new 一个 Agent（详见上方池注释）
    dispatcher: getPinnedAgent({
      address: resolved.address,
      family: resolved.family,
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    }),
  };
}
