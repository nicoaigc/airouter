/**
 * 插件更新检查结论的持久化（每日自动检查用）。
 *
 * ── 为什么不留在内存 ──
 * 结论只在浏览器内存里时，刷新页面就等于"没检查过"，而每天一次的定时任务
 * 在进程重启后也要重新等 24 小时 —— 用户会长期看不到任何标记。
 * 落库后：打开页面即可读到上次结论，调度器也能据此决定何时跑下一轮。
 *
 * ── 为什么一个插件一行、覆盖写 ──
 * 只关心"最近一次"是什么，历史对使用没有价值（哈希比对不承担审计职责）。
 * `unknown` 也照写：它本身是有意义的结论（"上游取不到"），
 * 但**不覆盖**上次的有效结论 —— 临时网络故障不该让"可升级"标记消失。
 */
import { desc, eq } from 'drizzle-orm';
import type { Database } from './db';
import { pluginUpdateChecks } from './schema';

/** 写入一条结论；同一个插件覆盖旧行 */
export interface UpdateCheckRecord {
  pluginId: string;
  verdict: string;
  info: Record<string, unknown>;
  checkedAt: Date;
}

export async function savePluginUpdateCheck(
  db: Database,
  record: UpdateCheckRecord,
): Promise<void> {
  await db.insert(pluginUpdateChecks).values(record).onConflictDoUpdate({
    target: pluginUpdateChecks.pluginId,
    set: {
      verdict: record.verdict,
      info: record.info,
      checkedAt: record.checkedAt,
    },
  });
}

/** 读取全部最近结论（状态端点直接回给前端） */
export async function listPluginUpdateChecks(
  db: Database,
): Promise<UpdateCheckRecord[]> {
  return db.select().from(pluginUpdateChecks);
}

/** 取最近一次检查时间；调度器据此判断"今天是不是已经查过" */
export async function lastPluginUpdateCheckAt(db: Database): Promise<Date | null> {
  const rows = await db
    .select({ checkedAt: pluginUpdateChecks.checkedAt })
    .from(pluginUpdateChecks)
    .orderBy(desc(pluginUpdateChecks.checkedAt))
    .limit(1);
  return rows[0]?.checkedAt ?? null;
}

/** 插件升级或卸载后清除旧结论，避免界面继续说"可更新" */
export async function deletePluginUpdateCheck(
  db: Database,
  pluginId: string,
): Promise<void> {
  await db.delete(pluginUpdateChecks).where(eq(pluginUpdateChecks.pluginId, pluginId));
}
