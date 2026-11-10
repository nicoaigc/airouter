import { randomUUID } from 'node:crypto';

/** M0：每请求 trace_id（NFR-09）；M1 起接入 AsyncLocalStorage 贯穿异步链路。 */
const ids = new WeakMap<object, string>();

export function traceIdFor(req: object): string {
  const existing = ids.get(req);
  if (existing) return existing;
  const id = randomUUID();
  ids.set(req, id);
  return id;
}

/**
 * 每请求的接收时刻（WeakMap，随请求对象回收）。
 *
 * ── 为什么需要按请求记，而不是在出错时取 now() ──
 * 错误处理器要补写 `request_logs`，而那张表的 `started_at` 语义是
 * 「请求到达时间」。若在出错时才取 now()，`started_at` 与 `ended_at`
 * 会几乎相等 —— 于是 `latency_ms` 恒为 0，**耗时指标对这类请求彻底失真**。
 *
 * 更糟的是它悄悄污染了"平均耗时"：413/400 这类在解析阶段就失败的请求
 * 本该显示"极快失败"，却会变成 0 ms，让"是不是卡在别处"完全看不出来。
 *
 * 在 onRequest 里记一次即可（bodyLimit 拒绝发生在 onRequest 之后），
 * 未记录时回落到 now()，保证任何调用路径都不会拿到 undefined。
 */
const startedAt = new WeakMap<object, Date>();

export function markRequestStart(req: object, at: Date = new Date()): void {
  if (!startedAt.has(req)) startedAt.set(req, at);
}

export function requestStartedAt(req: object): Date {
  return startedAt.get(req) ?? new Date();
}
