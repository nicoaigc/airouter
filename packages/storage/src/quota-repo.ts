/**
 * 配额窗口（FR-13 / FR-15）。
 *
 * 独立成文件而不是塞进 log-repo：配额是**每 Key 每窗口**的独立计数，
 * 与请求日志是两套生命周期（日志长期留存，配额窗口过期即作废）。
 * 混在一起会让"清理过期配额"和"清理过期日志"这两件完全不同的事纠缠。
 *
 * 窗口算法的取舍见 core/strategy.ts 的注释：选固定窗口，
 * 因为只有它能用一条 UPSERT 原子累加（FR-12 的硬要求）。
 */
import { and, eq, gte, lt, sql } from 'drizzle-orm';
import type { Database } from './db';
import { requestStatsMinute } from './schema';
import { windowStart, type QuotaConfig } from '@airouter/core';

/**
 * 从分钟聚合反推窗口用量。
 *
 * 为什么不建一张专门的 quota_window 表：分钟聚合已经按
 * (时间, 模型, 账户, 客户端Key, Key, 计量模式) 全维度记录了 requests，
 * 任何窗口的用量都能由它聚合得出。多一张表就多一处写放大与不一致风险。
 *
 * 代价：窗口必须是分钟整数倍才精确（聚合粒度决定的）。
 * 因此非整分钟窗口会被向上取整到分钟 —— 这是明确取舍，写在下面。
 */
export async function readKeyUsageInWindow(
  db: Database,
  opts: { keyPk: string; at: Date; config: QuotaConfig }
): Promise<number> {
  if (opts.config.windowSeconds <= 0) return 0;
  const start = windowStart(opts.at, opts.config.windowSeconds);
  const end = new Date(start.getTime() + opts.config.windowSeconds * 1000);

  const rows = await db
    .select({ requests: requestStatsMinute.requests })
    .from(requestStatsMinute)
    .where(
      and(
        eq(requestStatsMinute.keyPk, opts.keyPk),
        gte(requestStatsMinute.bucketUtc, start),
        lt(requestStatsMinute.bucketUtc, end)
      )
    );

  return rows.reduce((sum, r) => sum + Number(r.requests), 0);
}

/**
 * 判断某 Key 在当前窗口是否已超配额。
 *
 * 注意这不做"预占"：判断与真正的请求计数之间仍有窗口期，
 * 高并发下可能略微超出上限。这是有意的取舍 ——
 * 严格预占需要一条额外的 reserve/release 状态机，
 * 对单人规模的配额限制（每小时几百次）来说不划算，
 * 且超出几个请求的后果远小于引入状态机的复杂度。
 * **这个取舍必须写清楚，不能让人以为这里是精确的。**
 */
export async function isKeyQuotaExhausted(
  db: Database,
  opts: { keyPk: string; at: Date; config: QuotaConfig }
): Promise<boolean> {
  if (opts.config.maxRequests <= 0) return false;
  const used = await readKeyUsageInWindow(db, opts);
  return used >= opts.config.maxRequests;
}

/* ══════════════════════════════════════════════════════════════
   硬预占（FR-15）
   ══════════════════════════════════════════════════════════════ */

export interface QuotaReservation {
  /** 是否成功占到名额 */
  granted: boolean;
  /** 预占后该窗口的剩余额度 */
  remaining: number;
  /** 用于释放的句柄（granted=false 时为 null） */
  release: (() => Promise<void>) | null;
  /** 窗口起点，便于日志 */
  windowStartUtc: Date;
}

/**
 * 原子预占一个配额名额。
 *
 * ── 为什么上面的软检查不够 ──
 *
 * 「先 select 查已用量，再决定要不要放行」在并发下会超发：
 * 20 个请求同时读到"还剩 1 个"，然后 20 个全部放行。
 * 这不是理论问题，是所有"软检查"配额实现的通病。
 *
 * 这里用**条件 UPSERT** 把判断与写入合并进一条语句：
 *   INSERT ... ON CONFLICT DO UPDATE SET reserved = reserved + 1
 *     WHERE reserved < maxRequests
 * `RETURNING` 无行 = WHERE 没过 = 名额已满。
 * 判断与写入之间没有任何窗口。
 *
 * ── 为什么需要 release ──
 *
 * 预占的语义是"先占住，用不成要还回来"。请求失败不释放，
 * 一次上游故障就会白吃掉配额，之后即使上游恢复也发不出去。
 */
export async function reserveQuotaSlot(
  db: Database,
  opts: { keyPk: string; at: Date; config: QuotaConfig },
): Promise<QuotaReservation> {
  const config = opts.config;

  /* 未配置配额 → 直接放行，不写库（省一次写操作） */
  if (config.maxRequests <= 0 || config.windowSeconds <= 0) {
    return {
      granted: true,
      remaining: Number.MAX_SAFE_INTEGER,
      release: async () => { /* 没预占，无需释放 */ },
      windowStartUtc: opts.at,
    };
  }

  const start = windowStart(opts.at, config.windowSeconds);
  const limit = config.maxRequests;

  /**
   * WHERE 必须挂在 DO UPDATE 上，不能挂在外层 INSERT 上 ——
   * 外层 WHERE 只能挡 INSERT 分支，挡不住"行已存在时的 UPDATE"。
   * 这是条件 UPSERT 唯一容易写错的地方。
   */
  const rows = await db.execute<{ reserved: string }>(sql`
    insert into quota_reservations (key_pk, window_start, reserved)
    values (${opts.keyPk}::uuid, ${start}, 1)
    on conflict (key_pk, window_start) do update
      set reserved = quota_reservations.reserved + 1
      where quota_reservations.reserved < ${limit}
    returning reserved
  `);

  if (rows.rows.length === 0) {
    return { granted: false, remaining: 0, release: null, windowStartUtc: start };
  }

  const reserved = Number(rows.rows[0]!.reserved);

  /**
   * 每个 (key, window) 在第一次预占时顺手清一次过期窗口。
   *
   * 为什么挂在这里而不是起定时器：预占行的寿命只与窗口长度有关，
   * 与日志保留期（30/180 天）无关；用天数清会留下几万行，
   * 用定时器又要 manage 生命周期、还会让 39 个测试文件各自起一个 timer。
   * `reserved === 1` 恰好标识"这个窗口的第一条"，每个窗口只付一次
   * DELETE 的代价，且保留期正好是注释里要求的「两倍最长窗口」——
   * 早于 start - 2*window 的窗口不可能还有在途请求。
   */
  if (reserved === 1) {
    const cutoff = new Date(start.getTime() - config.windowSeconds * 1000 * 2);
    await db.execute(sql`
      delete from quota_reservations
      where key_pk = ${opts.keyPk}::uuid and window_start < ${cutoff}
    `);
  }

  let released = false;

  return {
    granted: true,
    remaining: Math.max(0, limit - reserved),
    windowStartUtc: start,
    release: async () => {
      if (released) return;
      released = true;
      /**
       * `greatest(0, reserved - 1)` 而不是直接 `reserved - 1`：
       * 万一有 bug 多释放了一次，负数会让配额永久性地"变多"，
       * 而且极难发现 —— 所有判断都还是"还有额度"。
       */
      await db.execute(sql`
        update quota_reservations
        set reserved = greatest(0, reserved - 1)
        where key_pk = ${opts.keyPk}::uuid and window_start = ${start}
      `);
    },
  };
}

/**
 * 清理过期预占行。
 *
 * 不清理会让这张表无限增长（每 Key 每窗口一行）。
 * 保留期应取"两倍最长窗口"，避免把还可能有效的窗口清掉。
 */
export async function cleanupQuotaReservations(
  db: Database,
  opts: { beforeUtc: Date },
): Promise<number> {
  const rows = await db.execute<{ count: string }>(sql`
    with deleted as (
      delete from quota_reservations where window_start < ${opts.beforeUtc}
      returning 1
    )
    select count(*)::text as count from deleted
  `);
  return Number(rows.rows[0]?.count ?? '0');
}
