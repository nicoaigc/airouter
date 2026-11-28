/**
 * 出站目的地校验（NFR-13 的第一重：保存时校验）。
 *
 * 为什么必须在「保存时」也校验一遍，而不是只在出站时拦：
 * 出站拦截的前提是请求真的发出去了。如果只做出站校验，恶意 base_url
 * 仍然会被存进库、被管理面列表展示、被导出成配置文件 —— 使用者会以为
 * "配好了"，直到某次请求打出内网才被拦。保存时拒绝 = 问题停在录入界面。
 *
 * 本文件只做**静态**判定（字面量与内网段）。DNS 解析后的实际 IP 校验
 * 与 Dispatcher 地址绑定属出站时行为（见 fetch.ts），两者不可互相替代：
 * 静态判定挡不住 DNS rebinding（域名解析到内网 IP），
 * 出站判定挡不住"存了个坏配置但一直没请求"。
 */

/** 明确禁止的协议：file / ftp / gopher 等都能被用来读本机文件或打内网 */
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * 内网与保留地址字面量。
 *
 * 覆盖范围刻意比"常见"更宽，因为漏一个就等于没有：
 *  - 回环、私有段、链路本地（含云元数据 169.254.169.254）
 *  - 0.0.0.0/8（在部分系统上等价于 localhost）
 *  - CGNAT 100.64/10（运营商级 NAT，容器网络里常见）
 *  - IPv6 回环、链路本地、唯一本地
 */
const PRIVATE_HOST_PATTERNS: RegExp[] = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^\[?::1\]?$/,
  /^\[?fe80:/i,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /^\[?::ffff:/i, // IPv4 映射的 IPv6，必须一并拦
];

export type UrlRejectReason =
  | 'invalid_url'
  | 'unsupported_protocol'
  | 'credentials_in_url'
  | 'private_host'
  | 'loopback_blocked';

export interface UrlCheck {
  ok: boolean;
  reason?: UrlRejectReason;
  /** 规范化后的 origin，供日志与错误提示用（不含用户信息） */
  normalized?: string;
}

/**
 * 允许回环地址的开关（**仅用于本机 mock 上游测试**）。
 *
 * 为什么做成环境变量而不是代码里的分支：代码分支会在生产被误开，
 * 而环境变量至少留下了一条可审计的启动配置痕迹。同时启动日志会打印
 * 它的状态（见 server.ts），避免"以为没开其实开了"。
 */
function loopbackAllowed(): boolean {
  return process.env.AIROUTER_ALLOW_LOOPBACK_UPSTREAM === '1';
}

export function checkUpstreamUrl(input: string): UrlCheck {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return { ok: false, reason: 'unsupported_protocol' };
  }

  // URL 内嵌凭据（https://user:pass@host）会被原样带进上游请求，
  // 也会出现在错误信息与日志里 —— 这是密钥泄漏的一个经典路径。
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials_in_url' };
  }

  const host = url.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';

  if (isLoopback && !loopbackAllowed()) {
    return { ok: false, reason: 'loopback_blocked' };
  }

  // 回环已单独处理（可能在测试模式下放行），其余内网段一律拒绝
  if (!isLoopback && PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
    return { ok: false, reason: 'private_host' };
  }

  return { ok: true, normalized: url.origin };
}

/**
 * 拼出上游端点。只接受固定路径，禁止从配置里读任意 path。
 *
 * NFR-18 的实质要求就是这个：目的地只能派生自已校验的 base_url，
 * 路径写死，否则「任意 URL」会让前面的校验形同虚设
 * （base_url 合法但路径指向 /admin 之类）。
 */
export function buildUpstreamUrl(baseUrl: string, path: '/v1/chat/completions' | '/v1/messages' | '/v1/models'): string {
  const base = baseUrl.replace(/\/+$/, '');
  // 用户会把版本段填进 base_url：标准 OpenAI 是 /v1，火山 Coding Plan 是 /api/plan/v3，
  // 火山 Agent Plan 的 Anthropic 端点是 /api/plan（无版本段，仍需补 /v1/messages）。
  // 凡 base 以 /v\d+ 结尾，说明版本已就位，去掉 path 的 /v1，避免 /v3/v1 或 /v1/v1。
  if (/\/v\d+$/.test(base) && path.startsWith('/v1')) {
    return base + path.slice(3);
  }
  return base + path;
}
