/**
 * 数据保留与清理（FR-18 / 需求方 2026-11-07 容量裁决）。
 *
 * 三条硬约束：
 *
 * 1. **两表寿命对称**。请求日志与分钟聚合必须用同一个截止点。
 *    只清日志不清聚合，会导致「明细没了但统计还在」——
 *    看板上的历史曲线还能点开，点进去却没有任何明细，使用者会以为数据丢了。
 *
 * 2. **时间与数量是两条独立约束，必须同时生效**。
 *    只按时间清理完全挡不住「短时间高吞吐」：30 分钟压测写了 43 万条日志，
 *    这些行全在 8 天保留期内，一条都不会被删。需求方明确给出的故障现场是
 *    旧系统因请求日志把 DB 撑到近 1 GB、软件整体卡顿，因此本版增加行数硬上限。
 *    两个阈值分别算出截止点，**取删得更多的那个**，两表共用，保住对称性。
 *
 * 3. **清理本身不能把服务清卡**。一次 delete 掉几十万行会长时间持锁；
 *    分批 + 单批上限 + 墙钟上限 + 批间让出 event loop，四者缺一不可。
 *    否则「为了解决卡顿而做的清理」会在清理那一刻成为新的卡顿源。
 */
import { and, desc, lte, sql } from 'drizzle-orm';
import type { Database } from './db';
import { requestLogs, requestStatsMinute } from './schema';

/**
 * 默认保留 8 天。
 *
 * 需求方 2026-11-07 裁决：「尽量少占用资源，日志别太大，超过一定数量要清理日志」。
 * 因此取 FR-18 的短保留口径，**否决 NFR-10 v2.3 的 30/180 天**。
 * NFR-10 当年上调的前提是 D-14 正文零存储后「容量不再是约束」，而实际故障
 * 证明容量仍是约束；两份规范互斥时以需求方最新的资源优先口径为准。
 */
export const DEFAULT_RETENTION_DAYS = 8;

/**
 * 保留期可配置上界。30 天只是防误填的防御性上界，不代表落实 NFR-10；
 * 默认仍是 8 天。裁决记录见 docs/21 §9。
 */
export const MAX_RETENTION_DAYS = 30;

/**
 * 请求日志行数硬上限。
 *
 * 取值依据：D-14 正文零存储后单行只有整数/枚举/请求画像（< 512 B），
 * 加上 tuple 头与两个 started_at 索引，按 ~600 B/行估算，
 * 5 万行约 30 MB 量级，与近 1 GB 的故障规模差一个数量级以上。
 * 单人本机应用保留最近 5 万次请求，足够回看趋势与排障。
 */
export const DEFAULT_MAX_LOG_ROWS = 50_000;
/**
 * 分钟聚合**刻意不设独立行数阈值**。
 *
 * 它的行由「分钟桶 × 账户 × 模型 × Key × usage_mode」组合产生，增长有天然的
 * 时间上界（8 天最多 11520 个分钟），不像日志按请求量线性涨；时间阈值加上
 * 日志数量阈值推进的更激进 cutoff，已经足够压住它。
 *
 * 更重要的是不能给两表各算一个 cutoff：日志按请求产生、聚合按分钟桶产生，
 * 时间尺度差一个量级（30 分钟压测里 43 万条日志与几百个桶），取较晚者会
 * 把另一张表整表删光。两表共用同一个 cutoff 才能守住寿命对称。
 */
/** 行数上限的合法区间：低于 500 会让清理过于频繁，高于 50 万失去保护意义。 */
export const MIN_ROW_LIMIT = 500;
export const MAX_ROW_LIMIT = 500_000;

/** 单批删除行数。1000 而不是 5000：缩小单事务锁范围，让在线请求插得进来。 */
export const DEFAULT_BATCH_SIZE = 1000;
/**
 * 最多执行几批，防止一次清理无限占用 IO。
 *
 * 50 批 × 1000 行 = 单轮 5 万行。取这个值是因为「硬上限」必须由清理速率兜住：
 * 实测 20 批删 2 万行仅耗 121 ms（PGlite WASM，10 万行表），
 * 50 批约 300 ms，仍远低于 2 s 墙钟预算；而 20 批/15 min 的旧组合等效
 * 只有 22 行/s，追不上 241 RPS 的写入，行数会一路涨到 500 MB。
 * 单轮删得动 + 周期够短 + truncated 追赶，三者缺一，行数上限就是假的。
 */
export const DEFAULT_MAX_BATCHES = 50;
/**
 * 一次清理的墙钟上限（ms）。超时就留到下一轮，宁可多跑几轮也不让
 * 清理长时间霸占 event loop —— 这正是老系统「整体卡顿」的成因之一。
 */
export const DEFAULT_MAX_CLEANUP_MS = 2000;

/** 注入到 API 层 / 调度器的容量策略，与 AppConfig 同源。 */
export interface RetentionLimits {
  maxLogRows: number;
}

/**
 * 完整保留策略。**必须贯穿自动清理与手动清理**：
 * 若调度器按 A 阈值、管理面「立即清理」按 B 阈值，界面显示与真实行为就会分叉，
 * 使用者会看到「点了清理但行数没降」这种最难排查的假故障。
 */
export interface RetentionPolicy extends RetentionLimits {
  retentionDays?: number;
}

export interface CleanupOptions {
  /** 保留天数。小于 1 时拒绝执行，避免误传 0 把数据清空。 */
  retentionDays?: number;
  /** 日志行数上限，默认 DEFAULT_MAX_LOG_ROWS */
  maxLogRows?: number;
  /** 单批删除行数上限，默认 1000 */
  batchSize?: number;
  /** 最多执行几批，默认 20 */
  maxBatches?: number;
  /** 一次清理的墙钟上限（ms），默认 2000 */
  maxDurationMs?: number;
  /** 注入时钟，便于测试 */
  now?: () => Date;
}

export type CleanupTrigger = 'time' | 'rows';

export interface CutoffDecision {
  /** 最终生效的截止点：时间与数量两条约束中删得更多的那个 */
  cutoff: Date;
  /** 纯时间阈值的截止点 */
  timeCutoff: Date;
  /** 纯数量阈值的截止点；null 表示两表都没超行数上限 */
  rowCutoff: Date | null;
  /** 哪个阈值决定了最终 cutoff，便于排障时解释「为什么昨天的数据也被删了」 */
  triggeredBy: CleanupTrigger;
}

export interface CleanupResult extends CutoffDecision {
  logsDeleted: number;
  statsDeleted: number;
  /** 是否因批次/墙钟上限提前停止（true 表示还有剩余，下一轮会继续） */
  truncated: boolean;
  durationMs: number;
}

export interface RetentionStatus extends CutoffDecision {
  retentionDays: number;
  maxLogRows: number;
  totalLogs: number;
  totalStats: number;
  /** 按最终 cutoff 计算、本轮会被删掉的行数 */
  expiredLogs: number;
  expiredStats: number;
  /** 当前是否已有任一张表超过行数上限 */
  overRowLimit: boolean;
}

/** 显式填错必须报错，不能静默回落默认值——那样上限会被悄悄绕过。 */
function parseRowLimit(v: number | undefined, fallback: number, key: string): number {
  const n = v ?? fallback;
  if (!Number.isInteger(n) || n < MIN_ROW_LIMIT || n > MAX_ROW_LIMIT) {
    throw new Error(`${key} must be an integer in ${MIN_ROW_LIMIT}..${MAX_ROW_LIMIT}, got ${n}`);
  }
  return n;
}

function validateOptions(opts: CleanupOptions): {
  retentionDays: number;
  maxLogRows: number;
  batchSize: number;
  maxBatches: number;
  maxDurationMs: number;
  now: () => Date;
} {
  const retentionDays = opts.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (!Number.isInteger(retentionDays) || retentionDays < 1) {
    throw new Error(`retentionDays must be >= 1, got ${retentionDays}`);
  }
  if (retentionDays > MAX_RETENTION_DAYS) {
    // 仓储层也校验，而不是只靠 API 层：手动脚本 / 未来的调度器都是调用方。
    throw new Error(`retentionDays must be >= 1 and <= ${MAX_RETENTION_DAYS}, got ${retentionDays}`);
  }
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatches = opts.maxBatches ?? DEFAULT_MAX_BATCHES;
  const maxDurationMs = opts.maxDurationMs ?? DEFAULT_MAX_CLEANUP_MS;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`batchSize must be >= 1, got ${batchSize}`);
  }
  if (!Number.isInteger(maxBatches) || maxBatches < 1) {
    throw new Error(`maxBatches must be >= 1, got ${maxBatches}`);
  }
  if (!Number.isFinite(maxDurationMs) || maxDurationMs < 1) {
    throw new Error(`maxDurationMs must be >= 1, got ${maxDurationMs}`);
  }
  return {
    retentionDays,
    maxLogRows: parseRowLimit(opts.maxLogRows, DEFAULT_MAX_LOG_ROWS, 'maxLogRows'),
    batchSize,
    maxBatches,
    maxDurationMs,
    now: opts.now ?? (() => new Date()),
  };
}

/**
 * 求「保留最新 N 行」的时间边界。
 *
 * 不用 `count(*)`：那要扫全表才能知道有没有超限，而这里一次倒序索引扫描
 * 最多读 N+1 个索引项就同时回答了「是否超限」和「边界在哪」。
 * `offset N` 有结果 ⇒ 表里严格超过 N 行，该行（第 N+1 新的）就是要删掉的
 * 最旧分界；无结果 ⇒ 未超限。`started_at` 上有索引前缀，走 index-only 扫描。
 *
 * 删除条件统一用 `<= cutoff`（见 deleteLogBatch），这样边界行也会被删，
 * 清理后精确回到 N 行。若用 `<`，边界行永远删不掉，稳态会是 N+1 行，
 * 且下一轮还会重复计算同一个边界 —— 看起来在干活，其实一行没少。
 */
async function logRowBoundary(db: Database, limit: number): Promise<Date | null> {
  const row = (await db.select({ at: requestLogs.startedAt }).from(requestLogs)
    .orderBy(desc(requestLogs.startedAt)).offset(limit).limit(1))[0];
  return row ? new Date(row.at) : null;
}

/**
 * 计算最终截止点。GET 状态端点与 POST 清理端点共用它，
 * 保证「界面显示的截止点」与「真正执行的删除」永远一致。
 */
export async function computeCleanupCutoff(
  db: Database,
  opts: CleanupOptions = {}
): Promise<CutoffDecision> {
  const p = validateOptions(opts);
  const timeCutoff = new Date(p.now().getTime() - p.retentionDays * 24 * 60 * 60 * 1000);

  // 数量阈值只看日志表；聚合表跟随同一个 cutoff，见 DEFAULT_MAX_LOG_ROWS 处的说明。
  const rowCutoff = await logRowBoundary(db, p.maxLogRows);

  const rowWins = rowCutoff !== null && rowCutoff.getTime() > timeCutoff.getTime();
  return {
    cutoff: rowWins ? rowCutoff : timeCutoff,
    timeCutoff,
    rowCutoff,
    triggeredBy: rowWins ? 'rows' : 'time',
  };
}

/**
 * 批间让出 event loop。
 *
 * PGlite 是 WASM 同步执行，`db.execute` 之间不会自然让出 CPU；
 * 不显式 yield 的话，连续 20 批 DELETE 会把在线请求整体堵住 2 秒。
 * setImmediate 在 Node 22 一定存在，这里仍做能力检测以兼容假定时器测试。
 */
function yieldToEventLoop(): Promise<void> {
  if (typeof setImmediate !== 'function') return Promise.resolve();
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** 删一批最旧的超期日志；返回实际删除行数。 */
async function deleteLogBatch(db: Database, cutoff: Date, size: number): Promise<number> {
  const res = await db.execute(
    sql`delete from request_logs where trace_id in (
          select trace_id from request_logs
          where started_at <= ${cutoff}
          order by started_at asc
          limit ${size}
        ) returning trace_id`
  );
  return Array.isArray(res.rows) ? res.rows.length : 0;
}

/** 分钟聚合同理；该表无主键，用 ctid 定位一批。 */
async function deleteStatsBatch(db: Database, cutoff: Date, size: number): Promise<number> {
  const res = await db.execute(
    sql`delete from request_stats_minute where ctid in (
          select ctid from request_stats_minute
          where bucket_utc <= ${cutoff}
          order by bucket_utc asc
          limit ${size}
        ) returning 1`
  );
  return Array.isArray(res.rows) ? res.rows.length : 0;
}

/**
 * 清理超期/超量数据。
 *
 * 两表共用同一个 cutoff、同一份批次预算、同一个墙钟预算：
 * 分开算会导致「日志清完了但聚合还剩一半」，下轮又从时间原点重算，
 * 既浪费 IO 又让两表在窗口期内不对称。
 */
export async function cleanupExpired(
  db: Database,
  opts: CleanupOptions = {}
): Promise<CleanupResult> {
  const p = validateOptions(opts);
  const decision = await computeCleanupCutoff(db, opts);
  const startedAt = Date.now();

  let logsDeleted = 0;
  let statsDeleted = 0;
  let logsDone = false;
  let statsDone = false;
  let batches = 0;

  while (batches < p.maxBatches) {
    if (Date.now() - startedAt >= p.maxDurationMs) break;

    if (!logsDone) {
      const n = await deleteLogBatch(db, decision.cutoff, p.batchSize);
      logsDeleted += n;
      if (n < p.batchSize) logsDone = true;
    } else if (!statsDone) {
      const n = await deleteStatsBatch(db, decision.cutoff, p.batchSize);
      statsDeleted += n;
      if (n < p.batchSize) statsDone = true;
    } else {
      break;
    }

    batches += 1;
    await yieldToEventLoop();
  }

  return {
    ...decision,
    logsDeleted,
    statsDeleted,
    // 还有一张表没清完就是被截断了；不假装清干净。
    truncated: !logsDone || !statsDone,
    durationMs: Date.now() - startedAt,
  };
}

/** 观察用：按指定截止点统计超期行数。 */
export async function countExpired(
  db: Database,
  opts: { retentionDays?: number; now?: () => Date; cutoff?: Date } = {}
): Promise<{ logs: number; stats: number; cutoff: Date }> {
  const p = validateOptions({ retentionDays: opts.retentionDays, now: opts.now });
  const cutoff = opts.cutoff ?? new Date(p.now().getTime() - p.retentionDays * 24 * 60 * 60 * 1000);

  const l = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(requestLogs)
    .where(lte(requestLogs.startedAt, cutoff));
  const s = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(requestStatsMinute)
    .where(lte(requestStatsMinute.bucketUtc, cutoff));

  return { logs: Number(l[0]?.n ?? 0), stats: Number(s[0]?.n ?? 0), cutoff };
}

/** 管理面状态：一次给齐「现在有多少、上限多少、按哪个阈值会清、会清掉多少」。 */
export async function readRetentionStatus(
  db: Database,
  opts: CleanupOptions = {}
): Promise<RetentionStatus> {
  const p = validateOptions(opts);
  const decision = await computeCleanupCutoff(db, opts);

  const [totals, expired] = await Promise.all([
    (async () => {
      const l = await db.select({ n: sql<number>`count(*)::int` }).from(requestLogs);
      const s = await db.select({ n: sql<number>`count(*)::int` }).from(requestStatsMinute);
      return { logs: Number(l[0]?.n ?? 0), stats: Number(s[0]?.n ?? 0) };
    })(),
    countExpired(db, {
      retentionDays: p.retentionDays,
      now: p.now,
      cutoff: decision.cutoff,
    }),
  ]);

  return {
    ...decision,
    retentionDays: p.retentionDays,
    maxLogRows: p.maxLogRows,
    totalLogs: totals.logs,
    totalStats: totals.stats,
    expiredLogs: expired.logs,
    expiredStats: expired.stats,
    overRowLimit: totals.logs > p.maxLogRows,
  };
}

/**
 * 统计区间进度：把分钟聚合汇总成看板需要的形状。
 *
 * 放在这里而不是 route 里，是因为它是**查询**而路由只做装配；
 * 也让"明细与聚合口径一致"这条断言能在同一文件内被审查。
 */
export async function aggregateStats(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date; usageMode?: 'native' | 'estimated' | 'unknown' }
): Promise<{
  requests: number;
  success: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  avgLatencyMs: number | null;
}> {
  const conditions = [
    sql`${requestStatsMinute.bucketUtc} >= ${opts.fromUtc}`,
    sql`${requestStatsMinute.bucketUtc} < ${opts.toUtc}`,
  ];
  if (opts.usageMode) {
    conditions.push(sql`${requestStatsMinute.usageMode} = ${opts.usageMode}`);
  }
  const where = and(...conditions);

  const rows = await db
    .select({
      requests: sql<number>`coalesce(sum(${requestStatsMinute.requests}), 0)::int`,
      success: sql<number>`coalesce(sum(${requestStatsMinute.success}), 0)::int`,
      inputTokens: sql<number>`coalesce(sum(${requestStatsMinute.inputTokens}), 0)::int`,
      outputTokens: sql<number>`coalesce(sum(${requestStatsMinute.outputTokens}), 0)::int`,
      cachedTokens: sql<number>`coalesce(sum(${requestStatsMinute.cachedTokens}), 0)::int`,
      latencyCount: sql<number>`coalesce(sum(${requestStatsMinute.latencyCount}), 0)::int`,
      latencySum: sql<number>`coalesce(sum(${requestStatsMinute.latencySum}), 0)::float8`,
    })
    .from(requestStatsMinute)
    .where(where);

  const r = rows[0];
  const count = Number(r?.latencyCount ?? 0);
  return {
    requests: Number(r?.requests ?? 0),
    success: Number(r?.success ?? 0),
    inputTokens: Number(r?.inputTokens ?? 0),
    outputTokens: Number(r?.outputTokens ?? 0),
    cachedTokens: Number(r?.cachedTokens ?? 0),
    // 没有延迟样本时返回 null 而不是 0 —— 0 会被看板画成"极快"，是假数据
    avgLatencyMs: count > 0 ? Number(r?.latencySum ?? 0) / count : null,
  };
}
