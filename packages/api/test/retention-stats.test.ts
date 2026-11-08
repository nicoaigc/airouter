/**
 * Phase 3：保留策略与统计聚合（FR-17 / FR-18）。
 *
 * 验证的重点是两条容易写错的对称性：
 *  1. 日志与聚合的寿命必须一致
 *  2. 明细合计与聚合合计必须完全相等（不是"差不多"）
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { windowStart } from '@airouter/core';
import {
  aggregateStats,
  cleanupExpired,
  countExpired,
  createPgliteDatabase,
  listRequestLogs,
  loadMigrationSql,
  requestLogs,
  MAX_RETENTION_DAYS,
  MIN_ROW_LIMIT,
  runMigrations,
  truncateAllTables,
  writeRequestLog,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance | undefined;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
});

beforeEach(async () => {
  await truncateAllTables(db);
  if (app) {
    await app.close();
    app = undefined;
  }
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

/** 写一条指定时间与用量的日志 */
async function seedLog(opts: {
  traceId: string;
  at: Date;
  status?: number;
  input?: number;
  output?: number;
  cached?: number;
  mode?: 'native' | 'estimated' | 'unknown';
}) {
  await writeRequestLog(db, {
    traceId: opts.traceId,
    startedAt: opts.at,
    endedAt: new Date(opts.at.getTime() + 100),
    statusCode: opts.status ?? 200,
    inputTokens: opts.input ?? 0,
    outputTokens: opts.output ?? 0,
    cachedTokens: opts.cached ?? 0,
    keyPk: null,
    clientKeyPk: null,
    fallbackCount: 0,
    errorSource: opts.status && opts.status >= 400 ? 'all_failed' : null,
    converterVersion: null,
    idempotencyKey: null,
    usageMode: opts.mode ?? 'native',
    pluginId: null,
    shape: null,
  });
}

describe('A. 保留期清理', () => {
  it('只清超期行，未超期的保留', async () => {
    const now = new Date('2026-11-06T12:00:00Z');
    await seedLog({ traceId: 'old-1', at: new Date('2026-10-20T00:00:00Z') });
    await seedLog({ traceId: 'old-2', at: new Date('2026-10-25T00:00:00Z') });
    await seedLog({ traceId: 'fresh', at: new Date('2026-11-05T00:00:00Z') });

    const res = await cleanupExpired(db, { retentionDays: 8, now: () => now });
    expect(res.logsDeleted).toBe(2);

    const left = await listRequestLogs(db);
    expect(left.map((l) => l.traceId)).toEqual(['fresh']);
  });

  it('retentionDays < 1 直接拒绝（防误传 0 清空全库）', async () => {
    await expect(cleanupExpired(db, { retentionDays: 0 })).rejects.toThrow(/must be >= 1/);
    await expect(cleanupExpired(db, { retentionDays: -1 })).rejects.toThrow(/must be >= 1/);
  });

  it('分批删除：batchSize 小于总数时通过多批完成', async () => {
    const now = new Date('2026-11-06T12:00:00Z');
    for (let i = 0; i < 12; i += 1) {
      await seedLog({ traceId: `b-${i}`, at: new Date('2026-10-01T00:00:00Z') });
    }
    const res = await cleanupExpired(db, { retentionDays: 8, batchSize: 5, maxBatches: 10, now: () => now });
    expect(res.logsDeleted).toBe(12);
    expect(res.truncated).toBe(false);
    expect(await countExpired(db, { retentionDays: 8, now: () => now })).toMatchObject({ logs: 0 });
  });

  it('批次上限触发时如实报告 truncated（不假装清完）', async () => {
    const now = new Date('2026-11-06T12:00:00Z');
    for (let i = 0; i < 12; i += 1) {
      await seedLog({ traceId: `t-${i}`, at: new Date('2026-10-01T00:00:00Z') });
    }
    const res = await cleanupExpired(db, { retentionDays: 8, batchSize: 5, maxBatches: 1, now: () => now });
    expect(res.truncated).toBe(true);
    expect(res.logsDeleted).toBe(5);
    // 还剩 7 条
    const r = await countExpired(db, { retentionDays: 8, now: () => now });
    expect(r.logs).toBe(7);
  });

  it('统计表也按同一保留期清理（两表寿命对称）', async () => {
    const now = new Date('2026-11-06T12:00:00Z');
    const old = new Date('2026-10-01T00:00:00Z');
    await seedLog({ traceId: 'x', at: old });

    // 直接写一条老的分钟聚合
    const { incrementRequestStats } = await import('@airouter/storage');
    await incrementRequestStats(db, {
      bucketUtc: old,
      model: 'm',
      accountPk: '00000000-0000-4000-8000-000000000001',
      clientKeyPk: '00000000-0000-4000-8000-000000000002',
      keyPk: '00000000-0000-4000-8000-000000000003',
      usageMode: 'native',
      success: true,
      inputTokens: 10,
      outputTokens: 5,
    });

    const res = await cleanupExpired(db, { retentionDays: 8, now: () => now });
    expect(res.logsDeleted).toBe(1);
    expect(res.statsDeleted).toBe(1);
  });

  it('仓储层也拒绝超过保留上限的值（不能只靠 API 层挡）', async () => {
    await expect(cleanupExpired(db, { retentionDays: MAX_RETENTION_DAYS + 1 }))
      .rejects.toThrow(/must be >= 1 and <=/);
    await expect(cleanupExpired(db, { retentionDays: 1.5 }))
      .rejects.toThrow(/must be >= 1/);
  });
});

describe('B. 统计聚合', () => {
  it('合计正确，且无样本时平均延迟为 null 而不是 0', async () => {
    const { incrementRequestStats } = await import('@airouter/storage');
    const at = new Date('2026-11-06T10:00:10Z');
    const bucket = windowStart(at, 60);
    const ids = {
      accountPk: '00000000-0000-4000-8000-000000000001',
      clientKeyPk: '00000000-0000-4000-8000-000000000002',
      keyPk: '00000000-0000-4000-8000-000000000003',
    };
    await incrementRequestStats(db, {
      bucketUtc: bucket, model: 'm', ...ids, usageMode: 'native', success: true,
      inputTokens: 100, outputTokens: 50, cachedTokens: 20, latencyMs: 200,
    });
    await incrementRequestStats(db, {
      bucketUtc: bucket, model: 'm', ...ids, usageMode: 'native', success: false,
      inputTokens: 30, outputTokens: 0, latencyMs: 100,
    });

    const agg = await aggregateStats(db, {
      fromUtc: new Date('2026-11-06T09:00:00Z'),
      toUtc: new Date('2026-11-06T11:00:00Z'),
    });
    expect(agg.requests).toBe(2);
    expect(agg.success).toBe(1);
    expect(agg.inputTokens).toBe(130);
    expect(agg.outputTokens).toBe(50);
    expect(agg.cachedTokens).toBe(20);
    expect(agg.avgLatencyMs).toBe(150);

    const empty = await aggregateStats(db, {
      fromUtc: new Date('2020-01-01T00:00:00Z'),
      toUtc: new Date('2020-01-02T00:00:00Z'),
    });
    expect(empty.requests).toBe(0);
    expect(empty.avgLatencyMs).toBeNull();
  });

  it('按 usage_mode 分开统计（FR-26 估算值不与精确值混算）', async () => {
    const { incrementRequestStats } = await import('@airouter/storage');
    const ids = {
      accountPk: '00000000-0000-4000-8000-000000000001',
      clientKeyPk: '00000000-0000-4000-8000-000000000002',
      keyPk: '00000000-0000-4000-8000-000000000003',
    };
    const bucket = new Date('2026-11-06T10:00:00Z');
    await incrementRequestStats(db, {
      bucketUtc: bucket, model: 'm', ...ids, usageMode: 'native', success: true, inputTokens: 100,
    });
    await incrementRequestStats(db, {
      bucketUtc: bucket, model: 'm', ...ids, usageMode: 'estimated', success: true, inputTokens: 40,
    });

    const window = { fromUtc: new Date('2026-11-06T09:00:00Z'), toUtc: new Date('2026-11-06T11:00:00Z') };
    const native = await aggregateStats(db, { ...window, usageMode: 'native' });
    const estimated = await aggregateStats(db, { ...window, usageMode: 'estimated' });
    expect(native.inputTokens).toBe(100);
    expect(estimated.inputTokens).toBe(40);
  });
});

describe('C. 管理面日志与统计端点', () => {
  it('GET /logs 返回列表且不含正文字段', async () => {
    app = await buildApp({ logger: false, database: db });
    await seedLog({ traceId: 'log-1', at: new Date(), input: 10, output: 5 });

    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/logs', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const rows = res.json() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    for (const f of ['requestBody', 'responseBody', 'messages', 'content']) {
      expect(Object.keys(rows[0]!)).not.toContain(f);
    }
  });

  it('GET /logs 非法 limit → 400', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/logs?limit=99999', headers: ADMIN });
    expect(res.statusCode).toBe(400);
  });

  it('GET /logs 非法时间 → 400（不静默忽略）', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/logs?from=not-a-date', headers: ADMIN });
    expect(res.statusCode).toBe(400);
  });

  it('GET /stats 返回 KPI + byUsageMode，无请求时 successRate 为 null', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/stats', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.requests).toBe(0);
    // 0% 会被看板画成"全挂了"，必须用 null 表示"没有数据"
    expect(body.successRate).toBeNull();
    expect(Array.isArray(body.byUsageMode)).toBe(true);
  });

  it('GET /stats 的 from >= to → 400', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/stats?from=2026-11-06T12:00:00Z&to=2026-11-06T10:00:00Z',
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(400);
  });

  it('GET /retention 报告超期行数', async () => {
    app = await buildApp({ logger: false, database: db });
    await seedLog({ traceId: 'old', at: new Date('2026-10-01T00:00:00Z') });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/retention', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(res.json().expiredLogs).toBeGreaterThanOrEqual(1);
  });

  it('POST /retention/cleanup 实际删除并回报条数', async () => {
    app = await buildApp({ logger: false, database: db });
    await seedLog({ traceId: 'old', at: new Date('2026-10-01T00:00:00Z') });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/retention/cleanup', headers: ADMIN, payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().logsDeleted).toBe(1);
    expect(res.json().truncated).toBe(false);
  });

  it('日志与统计端点同样受本机边界保护', async () => {
    app = await buildApp({ logger: false, database: db });
    const bad = await app.inject({
      method: 'GET', url: '/api/v1/admin/logs', headers: { host: 'evil.example' },
    });
    expect(bad.statusCode).toBe(403);
  });

  it('GET /retention 与 POST /cleanup 都拒绝任意放大的保留期', async () => {
    app = await buildApp({ logger: false, database: db });
    const tooLarge = String(MAX_RETENTION_DAYS + 1);
    const get = await app.inject({
      method: 'GET', url: `/api/v1/admin/retention?retentionDays=${tooLarge}`, headers: ADMIN,
    });
    expect(get.statusCode).toBe(400);
    const post = await app.inject({
      method: 'POST', url: `/api/v1/admin/retention/cleanup?retentionDays=${tooLarge}`,
      headers: ADMIN, payload: {},
    });
    expect(post.statusCode).toBe(400);
    // 边界值本身要能过，否则上限校验会误伤合法配置
    const ok = await app.inject({
      method: 'GET', url: `/api/v1/admin/retention?retentionDays=${MAX_RETENTION_DAYS}`,
      headers: ADMIN,
    });
    expect(ok.statusCode).toBe(200);
  });

  it('GET /operation-traces 返回留痕，且 limit 有上限', async () => {
    app = await buildApp({ logger: false, database: db });
    const { recordOperation } = await import('@airouter/storage');
    await recordOperation(db, { action: 'create_supplier', target: 'account:demo', result: 'ok' });
    await recordOperation(db, { action: 'deny_write', target: 'host:evil.example', result: 'denied' });

    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/operation-traces', headers: ADMIN,
    });
    expect(res.statusCode).toBe(200);
    const rows = res.json().data;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      action: expect.any(String), target: expect.any(String), result: expect.any(String),
      atUtc: expect.any(String),
    });
    // 序列化结果不得带明文密钥列（NFR-02）
    expect(res.body).not.toMatch(/secret_plain|secretPlain/);

    const bad = await app.inject({
      method: 'GET', url: '/api/v1/admin/operation-traces?limit=99999', headers: ADMIN,
    });
    expect(bad.statusCode).toBe(400);
    const boundary = await app.inject({
      method: 'GET', url: '/api/v1/admin/operation-traces?limit=200', headers: ADMIN,
    });
    expect(boundary.statusCode).toBe(200);
  });
});

/**
 * 容量上限（需求方 2026-11-07 裁决）：时间没超期也要按行数清理。
 * 这里用 buildApp 注入小上限，验证「自动清理用的策略」确实也作用于
 * 管理面「立即清理」—— 两边分叉是这类功能最难排查的假故障。
 */
describe('D. 管理面容量策略与自动清理同源', () => {
  const base = new Date('2026-11-07T00:00:00Z');

  async function seedMany(count: number): Promise<void> {
    for (let i = 0; i < count; i += 200) {
      const rows = [];
      for (let j = i; j < Math.min(i + 200, count); j += 1) {
        rows.push({
          traceId: `cap-${j}`,
          startedAt: new Date(base.getTime() + j * 1000),
          statusCode: 200,
          isSuccess: true,
        });
      }
      await db.insert(requestLogs).values(rows);
    }
  }

  it('GET /retention 回报当前行数、上限与触发原因', async () => {
    app = await buildApp({ logger: false, database: db });
    await seedLog({ traceId: 'fresh', at: new Date('2026-11-06T00:00:00Z') });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/retention', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.totalLogs).toBe(1);
    expect(b.maxLogRows).toBe(50_000);
    expect(b.overRowLimit).toBe(false);
    expect(['time', 'rows']).toContain(b.triggeredBy);
    expect(b.timeCutoff).toBeTypeOf('string');
  });

  it('注入小上限后，保留期内的数据也会被手动清理压回上限', async () => {
    app = await buildApp({
      logger: false,
      database: db,
      retention: { maxLogRows: MIN_ROW_LIMIT, retentionDays: 8 },
    });
    await seedMany(MIN_ROW_LIMIT + 10);

    const status = await app.inject({ method: 'GET', url: '/api/v1/admin/retention', headers: ADMIN });
    expect(status.json()).toMatchObject({
      totalLogs: MIN_ROW_LIMIT + 10,
      maxLogRows: MIN_ROW_LIMIT,
      overRowLimit: true,
      triggeredBy: 'rows',
      expiredLogs: 10,
    });

    const cleaned = await app.inject({
      method: 'POST', url: '/api/v1/admin/retention/cleanup', headers: ADMIN, payload: {},
    });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toMatchObject({ logsDeleted: 10, triggeredBy: 'rows', truncated: false });
    expect(cleaned.json().durationMs).toBeGreaterThanOrEqual(0);

    const after = await app.inject({ method: 'GET', url: '/api/v1/admin/retention', headers: ADMIN });
    expect(after.json()).toMatchObject({ totalLogs: MIN_ROW_LIMIT, overRowLimit: false });
  });

  it('未注入策略时按默认 5 万行，不误清 510 条保留期内数据', async () => {
    app = await buildApp({ logger: false, database: db });
    await seedMany(510);
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/retention/cleanup', headers: ADMIN, payload: {},
    });
    expect(res.json()).toMatchObject({ logsDeleted: 0, triggeredBy: 'time' });
  });
});
