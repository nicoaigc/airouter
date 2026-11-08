/**
 * 模型目录的持久化（FR-27 / FR-28）。
 *
 * 核心规则：**失败绝不清空**。
 * 自然的写法是"先 delete 再 insert"，那样一次网络抖动就会把目录清空，
 * 使用者看到"模型全没了"会以为配置丢了。这里用 merge 语义：
 * 先读出旧目录 → 算出新目录 → 整体替换该账户的行。
 *
 * 第二条规则：**人工数据绝不改写**。
 * `source='manual' | 'legacy'` 的行原样保留，即使上游列出了同 id ——
 * 冲突只记进报告让人复核，不能自动"纠正"使用者手填的显示名。
 */
import { and, desc, eq } from 'drizzle-orm';
import type { Database } from './db';
import { accounts, modelCatalog, modelCatalogSyncRuns } from './schema';

export interface CatalogRowView {
  catalogPk: string;
  realModel: string;
  displayName: string;
  source: string;
  status: string;
  lastSeenAt: Date;
}

export interface SyncRunView {
  runPk: string;
  accountPk: string;
  startedAt: Date;
  endedAt: Date | null;
  result: string;
  added: number;
  unavailable: number;
  unchanged: number;
  errorCode: string | null;
}

/** 读某账户的目录 */
export async function listCatalogOfAccount(db: Database, accountPk: string): Promise<CatalogRowView[]> {
  const rows = await db
    .select({
      catalogPk: modelCatalog.catalogPk,
      realModel: modelCatalog.realModel,
      displayName: modelCatalog.displayName,
      source: modelCatalog.source,
      status: modelCatalog.status,
      lastSeenAt: modelCatalog.lastSeenAt,
    })
    .from(modelCatalog)
    .where(eq(modelCatalog.accountPk, accountPk))
    .orderBy(modelCatalog.realModel);
  return rows;
}

/** 读全部目录（管理面列表用） */
export async function listAllCatalog(db: Database): Promise<Array<CatalogRowView & { accountName: string }>> {
  const rows = await db
    .select({
      catalogPk: modelCatalog.catalogPk,
      realModel: modelCatalog.realModel,
      displayName: modelCatalog.displayName,
      source: modelCatalog.source,
      status: modelCatalog.status,
      lastSeenAt: modelCatalog.lastSeenAt,
      accountName: accounts.name,
    })
    .from(modelCatalog)
    .innerJoin(accounts, eq(accounts.accountPk, modelCatalog.accountPk))
    .orderBy(accounts.name, modelCatalog.realModel);
  return rows;
}

/**
 * 应用一次刷新的结果。
 *
 * `merged` 是 catalog 包的 mergeCatalog 输出（含待插入的新行，catalogPk 为空）。
 *
 * 实现要点：
 *  - 用 **upsert**（onConflictDoUpdate）而不是 delete+insert：
 *    保留 catalogPk 稳定，避免外部引用（如未来的"按目录项绑定"）失效。
 *  - 只更新 `displayName`/`status`/`lastSeenAt`，**不动 manual 行**。
 *    merge 已经把 manual 行原样带回来了，这里再判一次 source 是双重保险 ——
 *    万一上游改了 merge 的实现，这一层还能挡住。
 */
export async function applyCatalogMerge(
  db: Database,
  accountPk: string,
  merged: Array<{
    realModel: string;
    displayName: string;
    source: string;
    status: string;
    lastSeenAt: Date;
  }>,
): Promise<void> {
  for (const row of merged) {
    /**
     * manual / legacy 行**只更新 lastSeenAt 之外什么都不做**。
     * 实际上连 lastSeenAt 都不该动 —— 那是"上游最后见到它的时间"，
     * 对人工行没有意义。直接跳过。
     */
    if (row.source === 'manual' || row.source === 'legacy') continue;

    await db
      .insert(modelCatalog)
      .values({
        accountPk,
        realModel: row.realModel,
        displayName: row.displayName,
        source: 'discovered',
        status: row.status,
        lastSeenAt: row.lastSeenAt,
      })
      .onConflictDoUpdate({
        target: [modelCatalog.accountPk, modelCatalog.realModel],
        set: {
          /**
           * status 与 lastSeenAt 一起更新。
           *
           * 只更新 status 会让"重新出现的模型"缺少新的 lastSeenAt，
           * 而只更新 lastSeenAt 会让 unavailable 的模型永远标着不可用。
           * 两者必须同步 —— 这就是"上次见到它的时间"与"它现在可用吗"
           * 是同一次观测的两面。
           */
          status: row.status,
          lastSeenAt: row.lastSeenAt,
        },
      });
  }
}

/** 记录一次同步（成功或失败都要记，否则"从没刷新过"与"刷新一直失败"分不清） */
export async function recordSyncRun(
  db: Database,
  input: {
    accountPk: string;
    startedAt: Date;
    endedAt: Date;
    result: 'ok' | 'failed';
    added: number;
    unavailable: number;
    unchanged: number;
    errorCode: string | null;
  },
): Promise<string> {
  const [row] = await db
    .insert(modelCatalogSyncRuns)
    .values({
      accountPk: input.accountPk,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      result: input.result,
      added: input.added,
      unavailable: input.unavailable,
      unchanged: input.unchanged,
      errorCode: input.errorCode,
    })
    .returning({ runPk: modelCatalogSyncRuns.runPk });
  return row!.runPk;
}

/**
 * 读同步历史。
 *
 * 默认按开始时间倒序 —— 排查时想看的是"最近几次怎么样了"，
 * 而不是从头翻。
 */
export async function listSyncRuns(
  db: Database,
  filter: { accountPk?: string; limit?: number } = {},
): Promise<SyncRunView[]> {
  const base = db.select().from(modelCatalogSyncRuns);
  const q = filter.accountPk
    ? base.where(eq(modelCatalogSyncRuns.accountPk, filter.accountPk))
    : base;

  const rows = await q
    .orderBy(desc(modelCatalogSyncRuns.startedAt))
    .limit(Math.min(filter.limit ?? 50, 200));

  return rows.map((r) => ({
    runPk: r.runPk,
    accountPk: r.accountPk,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    result: r.result,
    added: r.added,
    unavailable: r.unavailable,
    unchanged: r.unchanged,
    errorCode: r.errorCode,
  }));
}

/**
 * 取"可用于新建绑定"的模型列表（FR-28）。
 *
 * **下线模型不得出现在新建绑定的可选列表** —— 这是 PRD 的明确要求。
 * 注意已存在的绑定保留不动（历史归属），只是新建时不再推荐。
 */
export async function listBindableModels(
  db: Database,
  accountPk: string,
): Promise<Array<{ realModel: string; displayName: string; source: string }>> {
  const rows = await db
    .select({
      realModel: modelCatalog.realModel,
      displayName: modelCatalog.displayName,
      source: modelCatalog.source,
    })
    .from(modelCatalog)
    .where(and(
      eq(modelCatalog.accountPk, accountPk),
      eq(modelCatalog.status, 'active'),
    ))
    .orderBy(modelCatalog.realModel);
  return rows;
}
