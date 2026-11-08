/**
 * FR-19 兼容路径与版本弃用。
 *
 * 用 Fastify 的 rewriteUrl 在**路由匹配之前**把旧前缀映射到规范前缀，
 * 而不是给每个端点再注册一个别名：管理面 40+ 端点分散在 5 个
 * register* 模块里，逐个补别名必然漏，且以后每加一个端点都要记着补两次。
 *
 * 三条容易踩的边界：
 *
 * 1. `/api/v1/admin/*` 是**规范**路径，绝不能被 `/api/v1/*` 规则重写成
 *    `/v1/admin/*`。rewriteUrl 会改写 req.raw.url，而本机边界的
 *    isAdminRequest 读的就是它 —— 一旦前缀变了，管理面写操作就绕过了
 *    FR-01′ 的跨站写防护。这是安全约束，不是路径美化。
 * 2. 百分号编码路径（`%2F`）解码后前缀会变，重写同样会让边界层失明
 *    （RV-10 的回归点）。因此编码路径一律原样交给边界层判定。
 * 3. 同理，不能靠 `req.url` 反查"这是不是旧路径"（它已被改写）。
 *    rewriteUrl 里以原始请求对象为键打标记，onRequest 再读该标记加头。
 *
 * 规范路径：`/v1/*`（数据面）、`/api/v1/admin/*`（管理面）。
 * 兼容路径：`/openai/v1/*`、`/anthropic/v1/*`、`/api/v1/*`、`/api/admin/*`。
 */
import type { IncomingMessage } from 'node:http';
import { isAdminPath } from './local-boundary';

/** 顺序有意义：更具体的前缀在前；`/api/v1` 规则单独排除 admin。 */
const RULES: ReadonlyArray<{ from: string; to: string }> = [
  { from: '/api/admin', to: '/api/v1/admin' },
  { from: '/openai/v1', to: '/v1' },
  { from: '/anthropic/v1', to: '/v1' },
  { from: '/api/v1', to: '/v1' },
];

const CANONICAL_ADMIN = '/api/v1/admin';

/** 大小写不敏感：大写变体同样不能被当作可重写的旧数据面路径。 */
function isCanonicalAdminPath(pathname: string): boolean {
  const p = pathname.toLowerCase();
  return p === CANONICAL_ADMIN || p.startsWith(CANONICAL_ADMIN + '/');
}

/** 返回重写后的 URL（含 query）；无需重写时原样返回。 */
export function rewriteLegacyPath(url: string): string {
  const q = url.indexOf('?');
  const pathname = q === -1 ? url : url.slice(0, q);
  const suffix = q === -1 ? '' : url.slice(q);

  // 编码路径不参与重写：解码后前缀可能与字面不同，而 rewriteUrl 会改写
  // req.raw.url。原样交回，让边界层按 RV-10 的解码规则判定。
  if (pathname.includes('%')) return url;

  let rewritten = url;
  for (const rule of RULES) {
    if (pathname !== rule.from && !pathname.startsWith(rule.from + '/')) continue;
    if (rule.from === '/api/v1' && isCanonicalAdminPath(pathname)) continue;
    rewritten = rule.to + pathname.slice(rule.from.length) + suffix;
    break;
  }

  /**
   * 安全不变量（兜底）：重写不得把原本被识别为管理面的 URL 变成非管理面。
   * 规则表以后被人改动时，这道断言会挡住"顺手加一条前缀"造成鉴权后门。
   */
  if (isAdminPath(url) && !isAdminPath(rewritten)) return url;
  return rewritten;
}

export function isLegacyPath(url: string): boolean {
  return rewriteLegacyPath(url) !== url;
}

/**
 * 每次 buildApp 一份。以原始 IncomingMessage 为键，请求结束即随对象回收，
 * 不会像 Map 那样累积。
 */
export type LegacyMarker = WeakMap<object, true>;

export function createLegacyMarker(): {
  marker: LegacyMarker;
  rewriteUrl: (req: IncomingMessage) => string;
} {
  const marker: LegacyMarker = new WeakMap();
  return {
    marker,
    rewriteUrl: (req) => {
      const url = req.url ?? '/';
      const rewritten = rewriteLegacyPath(url);
      if (rewritten !== url) marker.set(req, true);
      return rewritten;
    },
  };
}
