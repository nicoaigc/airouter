/**
 * 操作留痕的读取（D-67）。
 *
 * ── 为什么从 `admin-repo.ts` 拆出来 ──
 * 那个文件已贴着 800 行门禁，而留痕读取与"供应商 / Key / 别名"的写入
 * 职责本来就不同：它是**只读的审计查询**，与 `log-repo` 的定位更近。
 *
 * ── 为什么必须分页 ──
 * 留痕只增不减。原先只有 `limit`（最多 200），页面拿满 200 条后表现得像
 * "全部" —— 再往后发生的事永远看不到。这与 D-56 修的请求日志是同一个病：
 * **缺"还有更多"的表达**，比缺功能更难被发现，因为列表看起来一切正常。
 */
import { desc, sql } from 'drizzle-orm';
import type { Database } from './db';
import { operationTraces } from './schema';

export interface OperationTraceRow {
  tracePk: string;
  action: string;
  target: string;
  result: string;
  atUtc: Date;
}

/**
 * 分页读取留痕。
 *
 * ── 排序必须补一个决胜键 ──
 * 固定 `atUtc desc` 是不够的：一次写操作可能在同一毫秒写多条留痕，
 * 此时它们在两次查询间的相对顺序不稳定，翻页会出现**重复或漏项** ——
 * 而这类错误看起来像"我明明做过那个操作，记录没了"。
 * 补 `tracePk desc` 让排序成为全序。
 *
 * ── `total` 与 `rows` 一次拿 ──
 * 前端靠它算页数。分两次查（先 count 再 select）会给出属于不同时刻的两个
 * 数，表现为"最后一页是空的"或"页数少一页"。
 */
export async function listOperationTracesPaged(
  db: Database,
  opts: { limit: number; offset: number },
): Promise<{ rows: OperationTraceRow[]; total: number }> {
  const [rows, counted] = await Promise.all([
    db
      .select({
        tracePk: operationTraces.tracePk,
        action: operationTraces.action,
        target: operationTraces.target,
        result: operationTraces.result,
        atUtc: operationTraces.atUtc,
      })
      .from(operationTraces)
      .orderBy(desc(operationTraces.atUtc), desc(operationTraces.tracePk))
      .limit(opts.limit)
      .offset(opts.offset),
    db.select({ n: sql<number>`count(*)::int` }).from(operationTraces),
  ]);
  return { rows, total: Number(counted[0]?.n ?? 0) };
}
