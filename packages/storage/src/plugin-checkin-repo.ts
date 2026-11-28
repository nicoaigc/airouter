/**
 * 插件签到结果的当日快照。
 *
 * 签到改的是**上游**状态，网关没有独立的"今天签没签"权威数据；
 * 唯一可靠来源是签到调用当时的返回。每次签到（自动/手动）落一行，
 * 管理面只读这张表，打开总览不会触发任何上游请求。
 */
import { eq, sql } from 'drizzle-orm';
import type { Database } from './db';
import { pluginCheckinResults } from './schema';

export interface PluginCheckinResultRow {
  pluginId: string;
  accountPk: string;
  day: string;
  ok: boolean;
  outcome: string | null;
  checkinClass: string;
  credit: number | null;
  message: string | null;
  checkedAt: Date;
}

export interface WritePluginCheckinResult {
  pluginId: string;
  accountPk: string;
  ok: boolean;
  /** 插件原始 outcome，原样保留供核对 */
  outcome: string | null;
  /** classifyOutcome 的归类（claimed / already / ineligible / inactive / failed） */
  checkinClass: string;
  credit?: number;
  message?: string | null;
  checkedAt?: Date;
}

/**
 * 签到按使用者本地日重置。用 +08:00 的日历日，而不是 UTC：
 * 否则每天早上 8 点前，"昨天已签"会被错记成"今天未签"。
 */
export function checkinDayOf(now: number | Date = Date.now()): string {
  const t = typeof now === 'number' ? now : now.getTime();
  return new Date(t + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 同一 (plugin, account, day) 覆盖写：最后一次签到就是当天的结论 */
export async function recordPluginCheckinResults(
  db: Database,
  rows: WritePluginCheckinResult[],
): Promise<void> {
  if (rows.length === 0) return;
  const day = checkinDayOf();
  await db.insert(pluginCheckinResults).values(rows.map((r) => ({
    pluginId: r.pluginId,
    accountPk: r.accountPk,
    day,
    ok: r.ok,
    outcome: r.outcome,
    checkinClass: r.checkinClass,
    credit: r.credit ?? null,
    message: r.message ?? null,
    checkedAt: r.checkedAt ?? new Date(),
  }))).onConflictDoUpdate({
    target: [
      pluginCheckinResults.pluginId,
      pluginCheckinResults.accountPk,
      pluginCheckinResults.day,
    ],
    set: {
      ok: sql`excluded.ok`,
      outcome: sql`excluded.outcome`,
      checkinClass: sql`excluded.checkin_class`,
      credit: sql`excluded.credit`,
      message: sql`excluded.message`,
      checkedAt: sql`excluded.checked_at`,
    },
  });
}

/** 取某一天的全部签到结论，供管理面只读展示 */
export async function listPluginCheckinResults(
  db: Database,
  day: string = checkinDayOf(),
): Promise<PluginCheckinResultRow[]> {
  return db.select().from(pluginCheckinResults).where(eq(pluginCheckinResults.day, day));
}
