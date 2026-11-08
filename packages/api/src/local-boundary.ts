import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ERROR_CODES, errorBody } from '@airouter/contracts';
import { traceIdFor } from './trace';

/**
 * FR-01' / NFR-16 / ADR-014：无账号体系，靠本机信任边界 + 跨站写防护。
 * 绑定 127.0.0.1 挡住 LAN，但挡不住浏览器恶意页面的跨站请求与 DNS rebinding：
 *
 *  - 所有管理面请求（含 GET）都校验 Host 必须是本机字面量。
 *    DNS rebinding 的关键特征就是 Host 为攻击者域名而连接落在 127.0.0.1，
 *    因此只校验写操作会让管理面读接口（配置摘要、用量、日志）可被跨站读取。
 *  - 写操作额外要求自定义头 + application/json，阻断 no-cors 简单请求。
 *  - Origin 存在时只校验其 host 为本机、端口不限（本机 dev server 与后端端口不同）。
 */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ADMIN_PREFIXES = ['/api/admin', '/api/v1/admin'];
/** Host 允许带任意端口，但主机名必须是本机字面量。 */
const LOCAL_HOSTNAME = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function normalizePath(url: string): string {
  // 统一百分号解码后再比较前缀，避免 %2F 等编码绕过（纵深防御，见 04 §7.2 RV-10）。
  const raw = url.split('?')[0] ?? url;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // 非法编码保持原样，交由后续校验拒绝。
  }
  return decoded.toLowerCase();
}

export function requestPath(req: FastifyRequest): string {
  return normalizePath(req.url);
}

/**
 * 纯字符串版本，供 URL 重写层复用。
 *
 * 存在的理由：rewriteUrl 会改写 req.raw.url，若重写后的前缀不再落在
 * ADMIN_PREFIXES 里，边界层就"看不见"这个请求了。重写前后必须用
 * **同一套**判定比较，否则等于用一条路径美化规则开了一个鉴权后门。
 */
export function isAdminPath(url: string): boolean {
  const p = normalizePath(url);
  return ADMIN_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + '/'));
}

export function isAdminRequest(req: FastifyRequest): boolean {
  return isAdminPath(req.url);
}

export function isAdminWrite(req: FastifyRequest): boolean {
  return WRITE_METHODS.has(req.method.toUpperCase()) && isAdminRequest(req);
}

function hostnameOf(value: string): string {
  // 去掉 scheme（Origin 形如 http://127.0.0.1:39001）后比较 host[:port]
  const bare = value.replace(/^https?:\/\//i, '');
  const cut = bare.search(/[/?#]/);
  return (cut === -1 ? bare : bare.slice(0, cut)).toLowerCase();
}

export interface BoundaryDecision {
  ok: boolean;
  reason?: string;
}

export function checkLocalWrite(req: FastifyRequest): BoundaryDecision {
  const h = req.headers;
  const host = h.host ?? '';
  if (!LOCAL_HOSTNAME.test(host)) return { ok: false, reason: 'invalid_host' };

  const origin = h.origin;
  if (origin) {
    if (!LOCAL_HOSTNAME.test(hostnameOf(origin))) return { ok: false, reason: 'cross_site_origin' };
  }

  // GET/HEAD 到此为止：Host 已证明请求来自本机而非 rebinding 域名。
  if (!WRITE_METHODS.has(req.method.toUpperCase())) return { ok: true };

  if (h['x-airouter-local'] !== '1') return { ok: false, reason: 'missing_local_header' };
  const contentType = (h['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return { ok: false, reason: 'non_json_content_type' };
  }
  return { ok: true };
}

export function registerLocalBoundary(app: FastifyInstance): void {
  // 必须是 async hook：Fastify 5 对同步两参数 hook 按「回调风格」等待 done()，
  // 放行分支返回 undefined 会挂起请求。async 返回 Promise<undefined> 才会继续链路。
  app.addHook('onRequest', async (req, reply) => {
    if (!isAdminRequest(req)) return;
    const decision = checkLocalWrite(req);
    if (!decision.ok) {
      return reply.code(403).send(errorBody(
        ERROR_CODES.FORBIDDEN,
        'local boundary check failed',
        traceIdFor(req),
        { reason: decision.reason },
      ));
    }
    return;
  });
}
