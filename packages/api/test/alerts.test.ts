/**
 * 告警派生（FR-20）。
 *
 * PRD 的验收条件写得很具体：
 *   「当天产生 3 条 5xx 日志，查询最近 24h 告警，3 条全部返回
 *      （跨 UTC+8 日界样本亦一致）」
 *
 * 后半句是重点 —— 它指向旧系统的一个真实 bug：用字符串比较日期，
 * 导致跨时区日界时漏数据。所以这里必须专门测"跨 UTC+8 的午夜"。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import { deriveAlerts } from '@airouter/core';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  writeRequestLog,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

afterAll(async () => {
  await handle.close();
});

beforeEach(async () => {
  await truncateAllTables(db);
});

async function log(opts: {
  traceId: string;
  at?: Date;
  statusCode?: number;
  errorSource?: string | null;
  keyPk?: string | null;
  idempotencyKey?: string | null;
}): Promise<void> {
  const at = opts.at ?? new Date();
  await writeRequestLog(db, {
    traceId: opts.traceId,
    startedAt: at,
    endedAt: at,
    firstChunkAt: null,
    statusCode: opts.statusCode ?? 200,
    inputTokens: 1, outputTokens: 1, cachedTokens: 0,
    keyPk: opts.keyPk === undefined ? '11111111-1111-4111-8111-111111111111' : opts.keyPk,
    clientKeyPk: '22222222-2222-4222-8222-222222222222',
    fallbackCount: 0,
    errorSource: opts.errorSource ?? ((opts.statusCode ?? 200) >= 400 ? 'all_failed' : null),
    converterVersion: null,
    idempotencyKey: opts.idempotencyKey ?? null,
    usageMode: 'native',
    pluginId: null,
    shape: null,
  });
}

const baseInput = (over: Partial<Parameters<typeof deriveAlerts>[0]> = {}) => ({
  byStatus: [],
  byErrorSource: [],
  totalRequests: 0,
  window: { fromUtc: new Date('2026-11-05T00:00:00Z'), toUtc: new Date('2026-11-06T00:00:00Z') },
  successRate: null,
  allFailedCount: 0,
  ...over,
});

describe('A. 派生规则（纯函数）', () => {
  it('无异常 → 无告警', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 100,
      successRate: 1,
      byStatus: [{ statusCode: 200, count: 100 }],
    }));
    expect(alerts).toEqual([]);
  });

  it('有 5xx → critical', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 10,
      successRate: 0.7,
      byStatus: [{ statusCode: 200, count: 7 }, { statusCode: 500, count: 3 }],
    }));
    const a = alerts.find((x) => x.kind === 'upstream_5xx');
    expect(a?.severity).toBe('critical');
    expect(a?.message).toContain('3');
  });

  it('5xx 占比高时措辞是"大面积"，占比低时是"偶发"', () => {
    const widespread = deriveAlerts(baseInput({
      totalRequests: 10, successRate: 0.5,
      byStatus: [{ statusCode: 500, count: 5 }],
    })).find((x) => x.kind === 'upstream_5xx');
    expect(widespread?.message).toContain('大面积');

    const sporadic = deriveAlerts(baseInput({
      totalRequests: 1000, successRate: 0.99,
      byStatus: [{ statusCode: 500, count: 1 }],
    })).find((x) => x.kind === 'upstream_5xx');
    expect(sporadic?.message).toContain('偶发');
  });

  it('全候选失败单独成一条（比 5xx 更具体）', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 5, successRate: 0,
      byStatus: [{ statusCode: 503, count: 5 }],
      byErrorSource: [{ errorSource: 'all_failed', count: 5 }],
      allFailedCount: 5,
    }));
    expect(alerts.some((a) => a.kind === 'all_candidates_failed')).toBe(true);
  });

  it('成功率低于 95% → warning；低于 80% → critical', () => {
    const warn = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.9,
      byStatus: [{ statusCode: 200, count: 90 }, { statusCode: 400, count: 10 }],
    }));
    expect(warn.find((a) => a.kind === 'low_success_rate')?.severity).toBe('warning');

    const crit = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.5,
      byStatus: [{ statusCode: 200, count: 50 }, { statusCode: 500, count: 50 }],
    }));
    expect(crit.find((a) => a.kind === 'low_success_rate')?.severity).toBe('critical');
  });

  it('429 达到阈值才报，且区分本地限流与上游限流', () => {
    // 未达阈值：4 次
    const quiet = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.96,
      byStatus: [{ statusCode: 200, count: 96 }, { statusCode: 429, count: 4 }],
    }));
    expect(quiet.some((a) => a.kind === 'rate_limited')).toBe(false);

    // 达阈值且多数是本地限的
    const local = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.9,
      byStatus: [{ statusCode: 200, count: 90 }, { statusCode: 429, count: 10 }],
      byErrorSource: [{ errorSource: 'rate_limit', count: 8 }, { errorSource: null, count: 90 }],
    })).find((a) => a.kind === 'rate_limited');
    expect(local?.message).toContain('本地限流');

    // 达阈值但多数是上游限的
    const upstream = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.9,
      byStatus: [{ statusCode: 200, count: 90 }, { statusCode: 429, count: 10 }],
      byErrorSource: [{ errorSource: 'all_failed', count: 10 }, { errorSource: null, count: 90 }],
    })).find((a) => a.kind === 'rate_limited');
    expect(upstream?.message).toContain('上游');
  });

  it('零星 4xx 不报（数量不够）', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.97,
      byStatus: [{ statusCode: 200, count: 97 }, { statusCode: 400, count: 3 }],
    }));
    expect(alerts.some((a) => a.kind === 'client_error_400')).toBe(false);
  });

  it('大量 4xx → info（不是 warning，因为多是调用方问题）', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 100, successRate: 0.9,
      byStatus: [{ statusCode: 200, count: 90 }, { statusCode: 401, count: 10 }],
    }));
    const a = alerts.find((x) => x.kind === 'client_error_401');
    expect(a?.severity).toBe('info');
  });

  it('对账不一致 → critical', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 10, successRate: 1, reconciled: false,
    }));
    expect(alerts.find((a) => a.kind === 'usage_mismatch')?.severity).toBe('critical');
  });

  it('重复转发 → critical', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 10, successRate: 1, duplicateForwardingCount: 2,
    }));
    const a = alerts.find((x) => x.kind === 'duplicate_forwarding');
    expect(a?.severity).toBe('critical');
    expect(a?.message).toContain('2');
  });

  it('按 severity 排序：critical 在前，info 在最后', () => {
    const alerts = deriveAlerts(baseInput({
      totalRequests: 200, successRate: 0.5,
      byStatus: [
        { statusCode: 200, count: 100 },
        { statusCode: 500, count: 50 },
        { statusCode: 429, count: 30 },
        { statusCode: 401, count: 20 },
      ],
      byErrorSource: [{ errorSource: 'all_failed', count: 50 }],
      allFailedCount: 50,
      duplicateForwardingCount: 1,
    }));

    const severities = alerts.map((a) => a.severity);
    const firstWarning = severities.indexOf('warning');
    const firstInfo = severities.indexOf('info');
    // 所有 critical 都在 warning 之前
    if (firstWarning >= 0) {
      expect(severities.slice(0, firstWarning).every((s) => s === 'critical')).toBe(true);
    }
    // warning 都在 info 之前
    if (firstInfo >= 0 && firstWarning >= 0) {
      expect(firstWarning).toBeLessThan(firstInfo);
    }
  });
});

describe('B. 跨 UTC+8 日界（旧系统的真实 bug）', () => {
  /**
   * 旧系统用字符串比较日期，跨时区日界会漏数据。
   *
   * 这里构造"UTC+8 的午夜前后"：UTC 的 15:59 与 16:01
   * 对应 UTC+8 的 23:59 与 00:01 —— 正好跨日。
   * 如果实现里用了字符串比较，这两条会被错误地分到不同天。
   */
  it('UTC+8 日界前后的日志都被同一 24h 窗口覆盖', async () => {
    const app = await buildApp({ logger: false, database: db });

    // UTC+8 的 23:59 = UTC 15:59（前一天）
    await log({ traceId: 'a', at: new Date('2026-11-05T15:59:00Z'), statusCode: 500 });
    // UTC+8 的 00:01 = UTC 16:01（后一天）
    await log({ traceId: 'b', at: new Date('2026-11-05T16:01:00Z'), statusCode: 500 });
    // 再加一条同一区间内的
    await log({ traceId: 'c', at: new Date('2026-11-05T20:00:00Z'), statusCode: 500 });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/alerts?from=2026-11-05T00:00:00Z&to=2026-11-06T00:00:00Z',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1' },
    });

    expect(res.statusCode).toBe(200);
    const alerts = res.json().alerts as Array<{ kind: string; message: string }>;
    const fiveXX = alerts.find((a) => a.kind === 'upstream_5xx');
    // 3 条全部被统计到，一条不漏
    expect(fiveXX?.message).toContain('3');
    await app.close();
  });

  it('PRD 验收：3 条 5xx 全部出现在最近 24h 告警里', async () => {
    const app = await buildApp({ logger: false, database: db });
    for (let i = 0; i < 3; i++) {
      await log({ traceId: `e${i}`, statusCode: 502, at: new Date(Date.now() - i * 60_000) });
    }

    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/alerts',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1' },
    });
    expect(res.statusCode).toBe(200);
    const basis = res.json().basis as { byStatus: Array<{ statusCode: number; count: number }> };
    const total5xx = basis.byStatus
      .filter((r) => r.statusCode >= 500)
      .reduce((s, r) => s + r.count, 0);
    expect(total5xx).toBe(3);
    await app.close();
  });
});

describe('C. GET /alerts 端点', () => {
  const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1' };

  it('无异常时 alerts 为空且 summary 全 0', async () => {
    await log({ traceId: 'ok', statusCode: 200 });
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/alerts', headers: ADMIN });
    expect(res.json().alerts).toEqual([]);
    expect(res.json().summary.total).toBe(0);
    await app.close();
  });

  it('summary 按级别统计正确', async () => {
    const app = await buildApp({ logger: false, database: db });
    for (let i = 0; i < 3; i++) {
      await log({ traceId: `s${i}`, statusCode: 503 });
    }
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/alerts', headers: ADMIN });
    const s = res.json().summary as { total: number; critical: number };
    expect(s.critical).toBeGreaterThanOrEqual(1);
    expect(s.total).toBeGreaterThanOrEqual(s.critical);
    await app.close();
  });

  it('basis 暴露派生依据，便于核对"为什么没报警"', async () => {
    const app = await buildApp({ logger: false, database: db });
    await log({ traceId: 'a', statusCode: 200 });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/alerts', headers: ADMIN });
    const basis = res.json().basis as { totalRequests: number; successRate: number | null };
    expect(basis.totalRequests).toBe(1);
    expect(basis.successRate).toBe(1);
    await app.close();
  });

  it('from >= to → 400', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/alerts?from=2026-11-06T10:00:00Z&to=2026-11-06T09:00:00Z',
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('端点受本机边界保护', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/alerts', headers: { host: 'evil.example' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('重复转发会被计入告警', async () => {
    const now = new Date();
    await log({ traceId: 'a', at: now, idempotencyKey: 'dup', statusCode: 200 });
    await log({ traceId: 'b', at: now, idempotencyKey: 'dup', statusCode: 200 });

    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/alerts', headers: ADMIN });
    expect((res.json().alerts as Array<{ kind: string }>).some((a) => a.kind === 'duplicate_forwarding')).toBe(true);
    await app.close();
  });
});
