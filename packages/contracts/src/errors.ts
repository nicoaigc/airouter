/** 02 文档 §5.2 统一错误码契约。details 禁止含密钥 / 完整请求体 / 上游凭据。 */
export const ERROR_CODES = {
  CLIENT_KEY_MISSING: 'client_key_missing',
  CLIENT_KEY_INVALID: 'client_key_invalid',
  CLIENT_KEY_DISABLED: 'client_key_disabled',
  FORBIDDEN: 'forbidden',
  MODEL_NOT_FOUND: 'model_not_found',
  IMPORT_VALIDATION_FAILED: 'import_validation_failed',
  INVALID_REQUEST: 'invalid_request',
  /**
   * 413：请求体超过上限。
   *
   * 为什么不复用 `invalid_request`：后者会让使用者去检查 JSON 语法与必填字段，
   * 而真实原因是**体积**，排查方向完全错。这个码是从 Fastify 默认 1 MiB
   * 那个隐性退化上暴露出来的（一张 1 MB 截图即触发），必须能一眼认出。
   */
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  RATE_LIMIT: 'rate_limit',
  UPSTREAM_RATE_LIMIT: 'upstream_rate_limit',
  EMPTY_STREAM: 'empty_stream',
  CONVERSION_ERROR: 'conversion_error',
  ALL_FAILED: 'all_failed',
  STORAGE_UNAVAILABLE: 'storage_unavailable',
  NOT_IMPLEMENTED: 'not_implemented',
  PLUGIN_MANIFEST_INVALID: 'plugin_manifest_invalid',
  // M0 骨架补充的两个通用码，M1 前回填 02 文档 §5.2 契约表（见 10 文档 §7）
  NOT_FOUND: 'not_found',
  INTERNAL_ERROR: 'internal_error',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    trace_id: string;
    details?: Record<string, unknown>;
  };
}

export function errorBody(
  code: string,
  message: string,
  traceId: string,
  details?: Record<string, unknown>,
): ErrorBody {
  const body: ErrorBody = { error: { code, message, trace_id: traceId } };
  if (details) body.error.details = details;
  return body;
}
