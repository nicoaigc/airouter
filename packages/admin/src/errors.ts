/**
 * 管理面错误：把「预期内的失败」与「真 bug」分开。
 *
 * 为什么不直接 throw new Error 交给全局错误处理器：
 * 全局处理器把所有 4xx 都映射成 `invalid_request`，但管理面需要区分
 * `not_found` / `duplicate` / `invalid_request` —— 前端要据此决定
 * 是「提示用户改输入」还是「刷新列表」，混成一个码就只能靠解析文案。
 *
 * 约定：带 status < 500 的都是预期失败，message 可以直接给用户看；
 * 5xx 不构造本类，让它走全局处理器（那里会把 message 换成固定文案，
 * 避免 SQL / 路径细节出网）。
 */
export class AdminError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }

  static notFound(what: string): AdminError {
    return new AdminError('not_found', 404, `${what} not found`);
  }

  /** 409 而非 400：语义是「请求本身合法，但与现有状态冲突」。 */
  static duplicate(what: string, details?: Record<string, unknown>): AdminError {
    return new AdminError('duplicate', 409, `${what} already exists`, details);
  }

  static invalid(message: string, details?: Record<string, unknown>): AdminError {
    return new AdminError('invalid_request', 400, message, details);
  }

  /**
   * 403：资源本身存在、请求也合法，但它由另一个模块托管，本入口无权写。
   * 用 400 会让前端以为"改一下输入就能过"，用 404 会让人以为数据丢了 ——
   * 两者都会把使用者引向错误的排查方向。
   */
  static forbidden(message: string, details?: Record<string, unknown>): AdminError {
    return new AdminError('forbidden', 403, message, details);
  }
}
