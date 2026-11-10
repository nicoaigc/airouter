/**
 * 请求体超限（413）的统一处理（FR-02 / NFR-19 / D-28）。
 *
 * ── 这个文件为什么存在 ──
 * 413 是**双重隐形**的失败，两处都必须处理，而且必须给同一个答案：
 *
 *  1. **功能隐形**：Fastify 默认 `bodyLimit` 是 1 MiB，而原项目（FastAPI）
 *     从不限制。迁移后它成了一个没人注意到的功能退化 —— 实测一张 1 MB
 *     截图（base64 后约 1.37 MB）就被拒，而"把截图丢给 agent 看"正是
 *     这个网关最常见的用法。真实反馈：一个长会话（历史 40 MiB）直接
 *     收不到响应，只看到 `413 Request body is too large`。
 *
 *  2. **日志隐形**：413 发生在 handler 之前，数据面的 `safeLog` 根本没机会
 *     执行 —— 后台日志页干净得像什么都没发生，排障时无从判断
 *     "是我发太大了，还是网关坏了"。
 *
 * 而第二个入口（onRequest 预检）是为了修第三个问题：
 * **经代理时 413 会退化成 500**。Fastify 在 parser 里发现超限就
 * `done(err)` 且不排空 body，Node 带着未读数据关 socket，上游看到
 * `ECONNABORTED`。实测同一个 17 MiB 请求：直连 413、经 vite 代理 500。
 */
import { ERROR_CODES, errorBody } from '@airouter/contracts';
import type { FastifyRequest } from 'fastify';
import { safeLog } from './safe-log';
import { markRequestStart, requestStartedAt, traceIdFor } from './trace';
import type { Database } from '@airouter/storage';

/** 带 body 的方法。GET/HEAD 不需要判断体积。 */
export function hasBodyMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
}

/**
 * 413 响应体。
 *
 * 用**专用错误码** `payload_too_large` 而不是复用 `invalid_request`：
 * 后者会让使用者去检查 JSON 语法与必填字段，而真实原因是体积 ——
 * 排查方向完全错，代价是白跑一圈。
 *
 * `details` 只放整数（上限与声明尺寸），不放任何正文片段（D-14）。
 */
export function payloadTooLargeBody(req: FastifyRequest, limit: number, declared?: number) {
  return errorBody(
    ERROR_CODES.PAYLOAD_TOO_LARGE,
    `request body exceeds the ${Math.floor(limit / 1024 / 1024)} MiB limit` +
      (declared && Number.isFinite(declared) && declared > 0 ? ` (got ${declared} bytes)` : ''),
    traceIdFor(req),
    {
      bodyLimitBytes: limit,
      ...(declared && Number.isFinite(declared) && declared > 0 ? { declaredBytes: declared } : {}),
    },
  );
}

/**
 * 补写一条 413 的 `request_logs`。
 *
 * **异步 fire-and-forget，不阻塞响应。** 错误处理器里再 await 只会把
 * 已经失败的请求拖得更慢，而补日志只是可观测性，不该有能力影响时延。
 *
 * `clientKeyPk` 记 null 是**正确的**：body 都没解析/没读，无从得知
 * 是哪个客户端 Key —— 编一个值会让按 Key 的对账口径出错。
 *
 * `errorSource` 用 `payload_too_large` 而不是 `bad_request`，
 * 让看板能把"体积超限"与"参数错误"分开统计。
 */
export function logPayloadTooLarge(db: Database | undefined, req: FastifyRequest, statusCode = 413): void {
  if (!db) return;
  // 预检路径没有经过 onRequest 的 markRequestStart 吗？经过的 —— hook 顺序保证
  // markRequestStart 在同一个 hook 内先执行。这里兜底一层，避免恒 0 的耗时。
  markRequestStart(req);
  void safeLog(db, {
    traceId: traceIdFor(req),
    startedAt: requestStartedAt(req),
    endedAt: new Date(),
    statusCode,
    clientKeyPk: null,
    errorSource: 'payload_too_large',
  });
}
