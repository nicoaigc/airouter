/**
 * 成功率口径（本轮修复的缺陷）。
 *
 * 背景：原先 `successRate = success / requests` 两个数都来自
 * `request_stats_minute`，而失败请求根本不进那张表
 * （account_pk / key_pk 是 NOT NULL，all_failed 时没有单一候选可归属）。
 * 结果分子分母都只剩成功的，比值恒等于 1 —— 上游全挂了仪表盘照样 100%。
 *
 * 这个文件锁四件事：
 *   1. 有失败时成功率必须 < 1（最直接的回归断言）
 *   2. success + failed + unknown === requests（自洽）
 *   3. 无请求时是 null 而不是 0（0% 会被误读成"全挂了"）
 *   4. is_success 由 statusCode 推导，调用方无法传错
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  writeRequestLog,
  readSuccessRate,
  readSuccessTimeline,
  listRequestLogs,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance;

const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1' };

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

afterAll(async () => {
  if (app) await app.close();
  await handle.close();
});

beforeEach(async () => {
  await truncateAllTables(db);
  if (app) await app.close();
});

/** 写一条日志。不传 statusCode 时默认 200。 */
async function log(traceId: string, statusCode: number, at = new Date()) {
  await writeRequestLog(db, {
    traceId,
    startedAt: at,
    endedAt: at,
    firstChunkAt: null,
    statusCode,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    keyPk: null,
    clientKeyPk: null,
    fallbackCount: 0,
    errorSource: statusCode >= 400 ? 'all_failed' : null,
    converterVersion: null,
    idempotencyKey: null,
    usageMode: 'native',
    pluginId: null,
    shape: null,
  });
}

const win = () => ({ fromUtc: new Date(Date.now() - 3_600_000), toUtc: new Date(Date.now() + 3_600_000) });

describe('readSuccessRate 的成功率口径', () => {
  it('5 成功 + 2 失败 → 5/7 而不是 100%', async () => {
    for (let i = 0; i < 5; i++) await log(`ok-${i}`, 200);
    await log('bad-1', 503);
    await log('bad-2', 500);

    const r = await readSuccessRate(db, win());
    expect(r.total).toBe(7);
    expect(r.success).toBe(5);
    expect(r.failed).toBe(2);
    expect(r.successRate).toBeCloseTo(5 / 7, 10);
    // 这条是回归断言：修复前这里是 1
    expect(r.successRate).toBeLessThan(1);
  });

  it('全部失败 → 0，而不是 null 或 100%', async () => {
    await log('a', 503);
    await log('b', 429);

    const r = await readSuccessRate(db, win());
    expect(r.success).toBe(0);
    expect(r.failed).toBe(2);
    // 0 与 null 语义不同：null = 没数据，0 = 有数据且全挂
    expect(r.successRate).toBe(0);
  });

  it('窗口内无请求 → null（不是 0）', async () => {
    const r = await readSuccessRate(db, win());
    expect(r.total).toBe(0);
    expect(r.successRate).toBeNull();
  });

  it('恒等式：success + failed + unknown === total', async () => {
    await log('ok', 200);
    await log('bad', 500);
    const r = await readSuccessRate(db, win());
    expect(r.success + r.failed + r.unknown).toBe(r.total);
  });

  it('窗口外的请求不计入', async () => {
    await log('in', 200, new Date());
    await log('out', 500, new Date('2020-01-01T00:00:00Z'));

    const r = await readSuccessRate(db, win());
    expect(r.total).toBe(1);
    expect(r.success).toBe(1);
    expect(r.successRate).toBe(1);
  });

  it('3xx 与 4xx 都算失败（只有 2xx 算成功）', async () => {
    await log('s', 204);
    await log('r', 301);
    await log('c', 401);

    const r = await readSuccessRate(db, win());
    expect(r.success).toBe(1);
    expect(r.failed).toBe(2);
  });
});

describe('is_success 由 statusCode 推导', () => {
  it('2xx → true；4xx/5xx → false；写入方无需传该字段', async () => {
    await log('a', 200);
    await log('b', 201);
    await log('c', 400);
    await log('d', 503);

    const rows = await listRequestLogs(db);
    const byTrace = new Map(rows.map((r) => [r.traceId, r.isSuccess]));
    expect(byTrace.get('a')).toBe(true);
    expect(byTrace.get('b')).toBe(true);
    expect(byTrace.get('c')).toBe(false);
    expect(byTrace.get('d')).toBe(false);
  });
});

describe('readSuccessTimeline 按分钟聚合', () => {
  it('同一分钟的请求合并到一个桶，成功率按该桶算', async () => {
    const t = new Date('2026-11-06T10:00:10Z');
    const sameMinute = new Date('2026-11-06T10:00:50Z');
    await log('a', 200, t);
    await log('b', 200, sameMinute);
    await log('c', 503, sameMinute);

    const points = await readSuccessTimeline(db, {
      fromUtc: new Date('2026-11-06T00:00:00Z'),
      toUtc: new Date('2026-11-06T23:59:59Z'),
    });
    expect(points).toHaveLength(1);
    expect(points[0]?.success).toBe(2);
    expect(points[0]?.failed).toBe(1);
    expect(points[0]?.successRate).toBeCloseTo(2 / 3, 10);
  });

  it('不同分钟分桶且按时间升序', async () => {
    await log('a', 200, new Date('2026-11-06T10:01:00Z'));
    await log('b', 503, new Date('2026-11-06T10:00:00Z'));

    const points = await readSuccessTimeline(db, {
      fromUtc: new Date('2026-11-06T00:00:00Z'),
      toUtc: new Date('2026-11-06T23:59:59Z'),
    });
    expect(points).toHaveLength(2);
    expect(points[0]!.minute < points[1]!.minute).toBe(true);
  });

  it('空窗口 → 空数组（不生成 0 值点）', async () => {
    const points = await readSuccessTimeline(db, {
      fromUtc: new Date('2026-11-01T00:00:00Z'),
      toUtc: new Date('2026-11-02T00:00:00Z'),
    });
    expect(points).toHaveLength(0);
  });
});

describe('GET /stats 的响应自洽', () => {
  it('含失败时 successRate < 1，且 success+failed+unknown === requests', async () => {
    app = await buildApp({ logger: false, database: db });
    for (let i = 0; i < 3; i++) await log(`ok-${i}`, 200);
    await log('bad', 503);

    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/stats', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.requests).toBe(4);
    expect(body.success).toBe(3);
    expect(body.failed).toBe(1);
    expect(body.successRate).toBeCloseTo(0.75, 10);
    expect(body.success + body.failed + body.unknownSuccess).toBe(body.requests);
  });

  it('无请求时 successRate 是 null，不是 0', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/stats', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(res.json().successRate).toBeNull();
    expect(res.json().requests).toBe(0);
  });

  it('GET /stats/success-timeline 返回分钟桶', async () => {
    app = await buildApp({ logger: false, database: db });
    await log('a', 200);
    await log('b', 503);

    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/stats/success-timeline', headers: ADMIN,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().points).toHaveLength(1);
    expect(res.json().points[0].successRate).toBeCloseTo(0.5, 10);
  });

  it('success-timeline 的 from >= to → 400', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/stats/success-timeline?from=2026-11-06T10:00:00Z&to=2026-11-06T09:00:00Z',
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(400);
  });
});
