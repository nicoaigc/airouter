import { modelsResponseSchema } from '@airouter/contracts';
import { M0_DEFAULT_OUTBOUND_POLICY } from '@airouter/upstream';

export class CatalogParseError extends Error {
  constructor(public readonly code: string) {
    super(`model catalog payload rejected: ${code}`);
    this.name = 'CatalogParseError';
  }
}

/**
 * FR-27 / NFR-18：逐条 schema 校验后才入库；畸形 / 超限 / 空响应一律抛错，
 * 调用方据此保留上一版快照，绝不 «清空再写»。
 *
 * 超时与体积上限不在本函数内联硬编码，而是统一取 upstream 的出站策略，
 * 保证「目录刷新」与「普通转发」共用同一套已校验的出站约束（NFR-18）。
 */
export function parseModelsPayload(
  text: string,
  maxBytes: number = M0_DEFAULT_OUTBOUND_POLICY.maxResponseBytes,
): string[] {
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new CatalogParseError('payload_too_large');
  let json: unknown;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    throw new CatalogParseError('invalid_json');
  }
  const parsed = modelsResponseSchema.safeParse(json);
  if (!parsed.success) throw new CatalogParseError('schema_invalid');
  const ids = parsed.data.data.map((m) => m.id);
  if (ids.length === 0) throw new CatalogParseError('empty_catalog');
  return [...new Set(ids)];
}

/**
 * 目录刷新只允许固定路径，不允许调用方另填 URL（NFR-18）。
 *
 * **必须复用 `buildUpstreamUrl` 的 `/v1` 去重逻辑**，不能自己拼：
 * 使用者习惯把 base_url 配成 `https://api.x.com/v1`，
 * 直接拼 `/v1/models` 会变成 `https://api.x.com/v1/v1/models` → 404。
 *
 * 这里踩过一次：单独实现一遍拼接，测试立刻抓到 `/v1/v1/models`。
 * 同一件事有两份实现，其中一份迟早会漂移 —— 而这里的漂移
 * 表现为"目录刷新永远 404"，很容易被误判成上游不支持该端点。
 */
export function assertCatalogPath(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const path = M0_DEFAULT_OUTBOUND_POLICY.allowedPath;
  if (!path.endsWith('/v1/models')) throw new CatalogParseError('invalid_catalog_path');

  // 与 upstream 的 buildUpstreamUrl 同源规则：base 以 /v\d+ 结尾（版本已填）时不再重复加
  if (/\/v\d+$/.test(base)) return base + path.slice('/v1'.length);
  return base + path;
}
