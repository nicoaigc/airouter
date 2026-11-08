/**
 * 用量对账（FR-22 后半：T+1 对账报表与重复转发告警）。
 *
 * ── 对账要对什么 ──
 *
 * 系统里有**两份**用量记录，来源不同：
 *   1. `request_logs`（明细）：每次请求一行，含 statusCode / token / idempotency_key
 *   2. `request_stats_minute`（聚合）：按分钟 + 模型 + 账户 + Key 聚合
 *
 * 正常情况下两者 token 合计必须**完全相等**（FR-18 的验收条件就是这条）。
 * 出现差异说明有 bug：
 *   - 聚合漏写（写日志成功但写聚合失败）
 *   - 聚合重复写（同一条请求被计了两次）
 *   - 保留期不对称（明细清早了/聚合清晚了）
 *
 * `request_logs` 只记成功的用量（失败请求 token 为 0，也进聚合条件不满足），
 * 所以对账口径必须只统计**成功请求**，否则会把"失败请求没进聚合"
 * 这个正常行为误判成差异。
 *
 * ── 重复转发告警 ──
 *
 * 同一 `idempotency_key` 出现多次转发的迹象。判据不是"日志里有两条同键"——
 * 那是正常的（首次 + 重放）。真正的重复转发是：
 * **同键有多条记录，且其中不止一条带 keyPk**（说明有多次真的打了上游）。
 * 重放的那条不该有 keyPk（它没选中任何候选）。
 */
import { and, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';
import type { Database } from './db';
import { requestLogs, requestStatsMinute } from './schema';

export interface ReconcileWindow {
  /** 对账区间起点（含） */
  fromUtc: Date;
  /** 对账区间终点（不含） */
  toUtc: Date;
}

export interface ReconcileReport {
  window: { from: string; to: string };
  /** 明细表统计（只算成功请求） */
  detail: { requests: number; inputTokens: number; outputTokens: number; cachedTokens: number };
  /** 聚合表统计 */
  aggregate: { requests: number; inputTokens: number; outputTokens: number; cachedTokens: number };
  /** 各项差异：正值表示聚合多于明细，负值表示明细多于聚合 */
  diff: { requests: number; inputTokens: number; outputTokens: number; cachedTokens: number };
  /** 是否完全一致（四个字段都必须为 0） */
  balanced: boolean;
  /**
   * 结论摘要。**必须给一句人话** —— 只给数字的话，
   * 看报表的人要自己算半天才知道"到底有没有问题"。
   */
  verdict: string;
}

/**
 * T+1 对账：比对明细与聚合的用量。
 *
 * 注意只统计**成功请求**（status 2xx）。理由见文件头：
 * 失败请求的 token 是 0 且不进聚合，把它算进明细会让差异恒为正。
 */
export async function reconcileUsage(db: Database, window: ReconcileWindow): Promise<ReconcileReport> {
  /* ── 明细侧 ── */
  const detailRows = await db
    .select({
      requests: sql<number>`count(*)::int`,
      inputTokens: sql<number>`coalesce(sum(${requestLogs.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${requestLogs.outputTokens}), 0)::int`,
      cachedTokens: sql<number>`coalesce(sum(${requestLogs.cachedTokens}), 0)::int`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, window.fromUtc),
      lt(requestLogs.startedAt, window.toUtc),
      /**
       * 只算成功：失败请求没有 token 消耗，也不该出现在聚合里。
       * 用 is_success 而不是 statusCode between 200 and 299 ——
       * 前者是写入时推导的，与成功率口径同源，避免两处判定不一致。
       */
      eq(requestLogs.isSuccess, true),
    ));

  /* ── 聚合侧 ── */
  const aggRows = await db
    .select({
      requests: sql<number>`coalesce(sum(${requestStatsMinute.requests}), 0)::int`,
      inputTokens: sql<number>`coalesce(sum(${requestStatsMinute.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${requestStatsMinute.outputTokens}), 0)::int`,
      cachedTokens: sql<number>`coalesce(sum(${requestStatsMinute.cachedTokens}), 0)::int`,
    })
    .from(requestStatsMinute)
    .where(and(
      gte(requestStatsMinute.bucketUtc, window.fromUtc),
      lt(requestStatsMinute.bucketUtc, window.toUtc),
    ));

  const d = detailRows[0] ?? { requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const a = aggRows[0] ?? { requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };

  const num = (v: unknown): number => Number(v ?? 0);
  const detail = {
    requests: num(d.requests),
    inputTokens: num(d.inputTokens),
    outputTokens: num(d.outputTokens),
    cachedTokens: num(d.cachedTokens),
  };
  const aggregate = {
    requests: num(a.requests),
    inputTokens: num(a.inputTokens),
    outputTokens: num(a.outputTokens),
    cachedTokens: num(a.cachedTokens),
  };

  const diff = {
    requests: aggregate.requests - detail.requests,
    inputTokens: aggregate.inputTokens - detail.inputTokens,
    outputTokens: aggregate.outputTokens - detail.outputTokens,
    cachedTokens: aggregate.cachedTokens - detail.cachedTokens,
  };

  const balanced = diff.requests === 0
    && diff.inputTokens === 0
    && diff.outputTokens === 0
    && diff.cachedTokens === 0;

  return {
    window: {
      from: window.fromUtc.toISOString(),
      to: window.toUtc.toISOString(),
    },
    detail,
    aggregate,
    diff,
    balanced,
    verdict: balanced
      ? `一致：${detail.requests} 条请求，${detail.inputTokens + detail.outputTokens} tokens 两处相符`
      : `不一致：请求数差 ${diff.requests}、input 差 ${diff.inputTokens}、` +
        `output 差 ${diff.outputTokens}、cached 差 ${diff.cachedTokens}。` +
        `正值表示聚合多于明细（疑似重复计数），负值表示明细多于聚合（疑似漏写聚合）`,
  };
}

export interface DuplicateForwarding {
  idempotencyKey: string;
  /** 该键下"真的打了上游"的次数（有 keyPk 的记录数） */
  forwardedTimes: number;
  /** 该键下的日志总数（含重放） */
  totalLogs: number;
}

/**
 * 重复转发检测（FR-22 告警部分）。
 *
 * 判据：同一 idempotency_key 下，**带 keyPk 的日志超过 1 条**。
 *
 * 为什么不用"日志总数 > 1"：首次 + 重放本来就是 2 条，那是正确行为。
 * 真正的问题是有 2 条以上都真的打了上游 —— 意味着幂等失效，
 * 上游被调用了多次，可能造成重复计费。
 *
 * 重放的那条不该有 keyPk，因为它没有选中任何候选
 * （见 chat-routes 里重放分支的 safeLog：只传 clientKeyPk 不传 keyPk）。
 */
export async function findDuplicateForwarding(
  db: Database,
  window: ReconcileWindow,
): Promise<DuplicateForwarding[]> {
  const rows = await db
    .select({
      idempotencyKey: requestLogs.idempotencyKey,
      forwardedTimes: sql<number>`count(*) filter (where ${requestLogs.keyPk} is not null)::int`,
      totalLogs: sql<number>`count(*)::int`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, window.fromUtc),
      lt(requestLogs.startedAt, window.toUtc),
      isNotNull(requestLogs.idempotencyKey),
    ))
    .groupBy(requestLogs.idempotencyKey)
    .having(sql`count(*) filter (where ${requestLogs.keyPk} is not null) > 1`);

  return rows.map((r) => ({
    idempotencyKey: String(r.idempotencyKey),
    forwardedTimes: Number(r.forwardedTimes),
    totalLogs: Number(r.totalLogs),
  }));
}
