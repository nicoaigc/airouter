/**
 * 日志容量上限的真实库回归（需求方 2026-11-07 裁决）。
 *
 * 覆盖的是老系统踩过的那个坑：只按时间清理时，短时间高吞吐产生的日志
 * 全都在保留期内，8 天里一条都不会被删，DB 一路涨到近 1 GB、软件整体卡顿。
 * 这里故意把 MAX 行数压到合法下限（500 行），用 500 多条数据复现。
 *
 * 另一个重点是「清理本身不能把服务清卡」：分批、批次/墙钟预算、批间让出
 * event loop 都要有断言，否则解决方案会变成新的故障源。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import {
  cleanupExpired,
  computeCleanupCutoff,
  readRetentionStatus,
  countExpired,
  createPgliteDatabase,
  loadMigrationSql,
  runMigrations,
  truncateAllTables,
  requestLogs,
  requestStatsMinute,
  MIN_ROW_LIMIT,
  MAX_ROW_LIMIT,
  DEFAULT_MAX_LOG_ROWS,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));
const CAP = MIN_ROW_LIMIT; // 500：用最小合法上限，避免测试真插 5 万行
const NOW = new Date('2026-11-07T12:00:00Z');
const BASE = new Date('2026-11-07T00:00:00Z');
/** 8 天保留期之外的老数据：批次/墙钟预算测试需要「确实有行可删」 */
const OLD = new Date('2026-10-01T00:00:00Z');
const IDS = {
  accountPk: '00000000-0000-4000-8000-000000000001',
  clientKeyPk: '00000000-0000-4000-8000-000000000002',
  keyPk: '00000000-0000-4000-8000-000000000003',
};

let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

beforeEach(async () => {
  await truncateAllTables(db);
});

afterAll(async () => {
  await handle?.close();
});

/** 批量插日志，全部落在 8 天保留期内（时间阈值完全不触发）。 */
async function seedLogs(count: number, opts: { base?: Date; stepMs?: number; prefix?: string } = {}): Promise<void> {
  const base = opts.base ?? BASE;
  const stepMs = opts.stepMs ?? 1000;
  const prefix = opts.prefix ?? 'cap';
  for (let i = 0; i < count; i += 200) {
    const rows = [];
    for (let j = i; j < Math.min(i + 200, count); j += 1) {
      rows.push({
        traceId: `${prefix}-${j}`,
        startedAt: new Date(base.getTime() + j * stepMs),
        statusCode: 200,
        isSuccess: true,
      });
    }
    await db.insert(requestLogs).values(rows);
  }
}

/** 按分钟桶插聚合；桶时间与日志同一区间，用于验证两表共用 cutoff。 */
async function seedStats(count: number, base = BASE): Promise<void> {
  for (let i = 0; i < count; i += 200) {
    const rows = [];
    for (let j = i; j < Math.min(i + 200, count); j += 1) {
      rows.push({
        bucketUtc: new Date(base.getTime() + j * 1000),
        model: 'm',
        ...IDS,
      });
    }
    await db.insert(requestStatsMinute).values(rows);
  }
}

const countLogs = async (): Promise<number> => {
  const r = await db.select({ n: sql<number>`count(*)::int` }).from(requestLogs);
  return Number(r[0]?.n ?? 0);
};
const countStats = async (): Promise<number> => {
  const r = await db.select({ n: sql<number>`count(*)::int` }).from(requestStatsMinute);
  return Number(r[0]?.n ?? 0);
};
const opts = (extra: Record<string, unknown> = {}) => ({
  retentionDays: 8,
  maxLogRows: CAP,
  now: () => NOW,
  ...extra,
});

describe('A. 数量阈值：时间没超期也必须清', () => {
  it('510 条全在保留期内 → 仍被清到恰好 500 条', async () => {
    await seedLogs(510);
    expect(await countLogs()).toBe(510);

    const res = await cleanupExpired(db, opts());
    expect(res.triggeredBy).toBe('rows');
    expect(res.rowCutoff).not.toBeNull();
    expect(res.logsDeleted).toBe(10);
    // 精确保留 N 行，不是 N+1：边界行本身也必须被删掉
    expect(await countLogs()).toBe(CAP);

    const left = await db.select({ traceId: requestLogs.traceId }).from(requestLogs)
      .orderBy(requestLogs.startedAt);
    expect(left.some((r) => r.traceId === 'cap-9')).toBe(false);
    expect(left.some((r) => r.traceId === 'cap-10')).toBe(true);
  });

  it('恰好等于上限时不删任何行（不能误伤边界）', async () => {
    await seedLogs(CAP);
    const res = await cleanupExpired(db, opts());
    expect(res.triggeredBy).toBe('time');
    expect(res.rowCutoff).toBeNull();
    expect(res.logsDeleted).toBe(0);
    expect(await countLogs()).toBe(CAP);
  });

  it('时间阈值仍单独生效，且报告为 time 触发', async () => {
    await seedLogs(3, { base: new Date('2026-10-01T00:00:00Z') });
    const res = await cleanupExpired(db, opts());
    expect(res.triggeredBy).toBe('time');
    expect(res.logsDeleted).toBe(3);
    expect(await countLogs()).toBe(0);
  });

  it('时间与数量同时命中时取删得更多的 cutoff', async () => {
    await seedLogs(3, { base: new Date('2026-10-01T00:00:00Z'), prefix: 'old' });
    await seedLogs(510);
    const d = await computeCleanupCutoff(db, opts());
    // 数量边界（2026-11-07 当天）远晚于 8 天时间边界（2026-10-30）
    expect(d.cutoff.getTime()).toBeGreaterThan(d.timeCutoff.getTime());
    expect(d.triggeredBy).toBe('rows');

    await cleanupExpired(db, opts());
    expect(await countLogs()).toBe(CAP);
  });

  it('两表共用同一 cutoff：聚合表跟着一起被压回去', async () => {
    await seedLogs(510);
    await seedStats(510);
    const res = await cleanupExpired(db, opts());
    expect(res.logsDeleted).toBe(10);
    // 桶时间与日志时间同区间，同一 cutoff 下也应删 10 行
    expect(res.statsDeleted).toBe(10);
    expect(await countStats()).toBe(CAP);
  });
});

describe('B. 状态口径与实际删除一致', () => {
  it('GET 状态显示的待删行数 == 实际删除行数', async () => {
    await seedLogs(510);
    const s = await readRetentionStatus(db, opts());
    expect(s.totalLogs).toBe(510);
    expect(s.maxLogRows).toBe(CAP);
    expect(s.overRowLimit).toBe(true);
    expect(s.expiredLogs).toBe(10);
    expect(s.triggeredBy).toBe('rows');

    const r = await cleanupExpired(db, opts());
    expect(r.logsDeleted).toBe(s.expiredLogs);
    expect((await readRetentionStatus(db, opts())).overRowLimit).toBe(false);
  });

  it('未超量时 countExpired / 状态 / 清理三者一致（都是 0）', async () => {
    await seedLogs(10);
    const s = await readRetentionStatus(db, opts());
    expect(s.expiredLogs).toBe(0);
    expect((await cleanupExpired(db, opts())).logsDeleted).toBe(0);
    expect((await countExpired(db, opts())).logs).toBe(0);
  });
});

describe('C. 清理不能把服务清卡', () => {
  it('批次预算用尽时如实报 truncated，剩余留到下一轮', async () => {
    await seedLogs(30, { base: OLD });
    const first = await cleanupExpired(db, opts({ batchSize: 5, maxBatches: 1 }));
    expect(first.logsDeleted).toBe(5);
    expect(first.truncated).toBe(true);

    const second = await cleanupExpired(db, opts({ batchSize: 5, maxBatches: 20 }));
    expect(second.logsDeleted).toBe(25);
    expect(second.truncated).toBe(false);
    expect(await countLogs()).toBe(0);
  });

  it('墙钟预算用尽时提前停，不把剩余批次硬跑完', async () => {
    await seedLogs(30, { base: OLD });
    const res = await cleanupExpired(db, opts({ batchSize: 5, maxDurationMs: 1 }));
    expect(res.truncated).toBe(true);
    expect(res.logsDeleted).toBeLessThan(30);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('批间让出 event loop：清理进行时外部回调仍能执行', async () => {
    await seedLogs(30, { base: OLD });
    let yielded = false;
    const cleaning = cleanupExpired(db, opts({ batchSize: 5 }));
    setImmediate(() => { yielded = true; });
    await cleaning;
    expect(yielded).toBe(true);
  });
});

describe('E. 高吞吐下清理必须追得上写入（2026-11-07 二次复核）', () => {
  /**
   * 这组用例针对的是「硬上限其实是纸面数字」的缺陷：
   * 旧策略 15 min 周期 + 每轮 2 万行，等效 22 行/s，而压测写入 241 RPS，
   * 行数会单调增长，约 1.4 小时把表推到 500 MB（实测 459.6 B/行含索引）。
   * 修复后周期 1 min + 每轮 5 万行 + truncated 追赶，这里锁定「不增长」。
   */
  it('持续高吞吐：20 轮「写入 + 清理」后行数恒定在上限，不单调增长', async () => {
    // 预置满额，且各轮时间戳严格递增、互不重叠，避免并列时间干扰边界
    await seedLogs(CAP, { prefix: 'flow-init', stepMs: 1 });
    const counts: number[] = [];

    for (let round = 0; round < 20; round += 1) {
      await seedLogs(200, {
        base: new Date(BASE.getTime() + (round + 1) * 1000),
        stepMs: 1,
        prefix: `flow-${round}`,
      });
      const r = await cleanupExpired(db, opts({ maxBatches: 50 }));
      expect(r.durationMs).toBeLessThan(2000);
      counts.push(await countLogs());
    }

    // 4,000 行累计写入后仍是 500 行；旧策略在这里会一路涨到 4,500 行
    expect(counts.every((n) => n === CAP)).toBe(true);
    expect(counts.at(-1)).toBe(CAP);
    expect(await countLogs()).toBe(CAP);
  });

  it('突发积压：单轮预算删不完时，连续追赶有限轮后收敛到上限', async () => {
    await seedLogs(3_000, { prefix: 'burst', stepMs: 1 });
    expect(await countLogs()).toBe(3_000);

    let rounds = 0;
    let last = await cleanupExpired(db, opts({ maxBatches: 2, batchSize: 200 }));
    rounds += 1;
    // 模拟 janitor 的「truncated 就立即再跑一轮」，带硬上限防止测试挂死
    while (last.truncated && rounds < 30) {
      last = await cleanupExpired(db, opts({ maxBatches: 2, batchSize: 200 }));
      rounds += 1;
    }

    expect(last.truncated).toBe(false);
    expect(rounds).toBeGreaterThan(1);   // 确实发生了追赶，不是一轮清完的假象
    expect(rounds).toBeLessThan(30);     // 且是有界收敛，不是无限循环
    expect(await countLogs()).toBe(CAP);
  });
});

describe('D. 上限校验不能被绕过', () => {
  it('行数上限为 0 / 非整数 / 超上界一律拒绝', async () => {
    await expect(cleanupExpired(db, opts({ maxLogRows: 0 }))).rejects.toThrow(/maxLogRows/);
    await expect(cleanupExpired(db, opts({ maxLogRows: 1.5 }))).rejects.toThrow(/maxLogRows/);
    await expect(cleanupExpired(db, opts({ maxLogRows: MAX_ROW_LIMIT + 1 }))).rejects.toThrow(/maxLogRows/);
    await expect(readRetentionStatus(db, opts({ maxLogRows: 0 }))).rejects.toThrow(/maxLogRows/);
  });

  it('批次与墙钟参数非法也拒绝，而不是静默回落', async () => {
    await expect(cleanupExpired(db, opts({ batchSize: 0 }))).rejects.toThrow(/batchSize/);
    await expect(cleanupExpired(db, opts({ maxBatches: 0 }))).rejects.toThrow(/maxBatches/);
    await expect(cleanupExpired(db, opts({ maxDurationMs: 0 }))).rejects.toThrow(/maxDurationMs/);
  });

  it('默认上限是 5 万行量级，不是 1 GB 量级', () => {
    expect(DEFAULT_MAX_LOG_ROWS).toBe(50_000);
    expect(DEFAULT_MAX_LOG_ROWS).toBeLessThanOrEqual(MAX_ROW_LIMIT);
  });
});
