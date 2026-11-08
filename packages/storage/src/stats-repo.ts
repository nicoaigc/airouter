/**
 * 分钟聚合的原子计数（M1 / FR-12 / FR-18）。
 *
 * 核心约束：**计数必须在一条 SQL 内完成读改写**，
 * 不能「先 select 再 update」——那样 N 个并发会互相覆盖，
 * 而这正是旧系统 token 统计对不上账的根因之一。
 *
 * 语义：同键累加（requests + 1），不是覆盖。
 * FR-26：usage_mode 进唯一键，estimated / unknown 不与精确值混桶。
 */
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import type { Database } from './db';
import { requestStatsMinute } from './schema';
import type { UsageMode } from '@airouter/core';

/** 把任意时间截断到分钟（UTC），保证同一分钟落到同一桶。 */
export function truncateToMinute(at: Date): Date {
  const ms = 60_000;
  return new Date(Math.floor(at.getTime() / ms) * ms);
}

export interface RequestIncrement {
  bucketUtc: Date;
  model: string;
  accountPk: string;
  clientKeyPk: string;
  keyPk: string;
  usageMode: UsageMode;
  success: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  latencyMs?: number;
}

/**
 * 单条 upsert 累加。字段分两类：
 *   计数类（requests / success / tokens / latencyCount）—— 累加
 *   求和类（latencySum）—— 累加
 * 全部用 `table.column + excluded.column` 形式，在同一条语句内完成。
 */
export async function incrementRequestStats(
  db: Database,
  input: RequestIncrement
): Promise<void> {
  const bucket = truncateToMinute(input.bucketUtc);
  const successInc = input.success ? 1 : 0;

  await db
    .insert(requestStatsMinute)
    .values({
      bucketUtc: bucket,
      model: input.model,
      accountPk: input.accountPk,
      clientKeyPk: input.clientKeyPk,
      keyPk: input.keyPk,
      usageMode: input.usageMode,
      requests: 1,
      success: successInc,
      inputTokens: input.inputTokens ?? 0,
      outputTokens: input.outputTokens ?? 0,
      cachedTokens: input.cachedTokens ?? 0,
      latencySum: input.latencyMs ?? 0,
      latencyCount: input.latencyMs === undefined ? 0 : 1,
    })
    .onConflictDoUpdate({
      target: [
        requestStatsMinute.bucketUtc,
        requestStatsMinute.model,
        requestStatsMinute.accountPk,
        requestStatsMinute.clientKeyPk,
        requestStatsMinute.keyPk,
        requestStatsMinute.usageMode,
      ],
      set: {
        requests: sql`${requestStatsMinute.requests} + 1`,
        success: sql`${requestStatsMinute.success} + ${successInc}`,
        inputTokens: sql`${requestStatsMinute.inputTokens} + ${input.inputTokens ?? 0}`,
        outputTokens: sql`${requestStatsMinute.outputTokens} + ${input.outputTokens ?? 0}`,
        cachedTokens: sql`${requestStatsMinute.cachedTokens} + ${input.cachedTokens ?? 0}`,
        latencySum: sql`${requestStatsMinute.latencySum} + ${input.latencyMs ?? 0}`,
        latencyCount: sql`${requestStatsMinute.latencyCount} + ${input.latencyMs === undefined ? 0 : 1}`,
      },
    });
}

/** 读取某时间区间的聚合（左闭右开，UTC）。 */
export async function readStatsWindow(
  db: Database,
  fromUtc: Date,
  toUtc: Date,
  filter?: { usageMode?: UsageMode; model?: string }
) {
  const conditions = [
    gte(requestStatsMinute.bucketUtc, fromUtc),
    lt(requestStatsMinute.bucketUtc, toUtc),
  ];
  if (filter?.usageMode) conditions.push(eq(requestStatsMinute.usageMode, filter.usageMode));
  if (filter?.model) conditions.push(eq(requestStatsMinute.model, filter.model));

  return db
    .select()
    .from(requestStatsMinute)
    .where(and(...conditions));
}
