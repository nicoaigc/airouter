/**
 * 用量对账与重复转发告警（FR-22 后半）。
 *
 * 对账的价值在于「明细与聚合必须完全相等」这条硬约束（FR-18 验收）。
 * 出现差异一定是 bug，所以测试要证明两件事：
 *   ① 正常数据下 balanced = true（不能有假警报）
 *   ② 人为制造漏写/重复写时能检出（不能永远绿灯）
 *
 * 只有 ① 的测试等于没测 —— 一个永远返回 balanced=true 的函数也能通过。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  writeRequestLog,
  incrementRequestStats,
  reconcileUsage,
  findDuplicateForwarding,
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

const T = new Date('2026-11-05T10:00:00Z');
const win = { fromUtc: new Date('2026-11-05T00:00:00Z'), toUtc: new Date('2026-11-06T00:00:00Z') };

/** 写一条成功日志 + 对应的聚合（成对出现时对账才平衡） */
async function logAndAggregate(opts: {
  traceId: string;
  at?: Date;
  input?: number;
  output?: number;
  cached?: number;
  statusCode?: number;
  idempotencyKey?: string;
  keyPk?: string | null;
  withAggregate?: boolean;
}): Promise<void> {
  const at = opts.at ?? T;
  const statusCode = opts.statusCode ?? 200;
  await writeRequestLog(db, {
    traceId: opts.traceId,
    startedAt: at,
    endedAt: at,
    firstChunkAt: null,
    statusCode,
    inputTokens: opts.input ?? 100,
    outputTokens: opts.output ?? 20,
    cachedTokens: opts.cached ?? 0,
    keyPk: opts.keyPk === undefined ? '11111111-1111-4111-8111-111111111111' : opts.keyPk,
    clientKeyPk: '22222222-2222-4222-8222-222222222222',
    fallbackCount: 0,
    errorSource: statusCode >= 400 ? 'all_failed' : null,
    converterVersion: null,
    idempotencyKey: opts.idempotencyKey ?? null,
    usageMode: 'native',
    pluginId: null,
    shape: null,
  });

  if (opts.withAggregate !== false && statusCode < 300) {
    await incrementRequestStats(db, {
      bucketUtc: at,
      model: 'm',
      accountPk: '33333333-3333-4333-8333-333333333333',
      clientKeyPk: '22222222-2222-4222-8222-222222222222',
      keyPk: '11111111-1111-4111-8111-111111111111',
      usageMode: 'native',
      success: true,
      inputTokens: opts.input ?? 100,
      outputTokens: opts.output ?? 20,
      cachedTokens: opts.cached ?? 0,
      latencyMs: 100,
    });
  }
}

describe('A. 正常数据下必须平衡（不能有假警报）', () => {
  it('明细与聚合成对写入 → balanced=true', async () => {
    await logAndAggregate({ traceId: 'a', input: 100, output: 20 });
    await logAndAggregate({ traceId: 'b', input: 200, output: 40 });

    const r = await reconcileUsage(db, win);
    expect(r.balanced).toBe(true);
    expect(r.detail.requests).toBe(2);
    expect(r.aggregate.requests).toBe(2);
    expect(r.detail.inputTokens).toBe(300);
    expect(r.aggregate.inputTokens).toBe(300);
    expect(r.verdict).toContain('一致');
  });

  it('失败请求不进对账分子（没有 token，也不该在聚合里）', async () => {
    await logAndAggregate({ traceId: 'ok', input: 100, output: 20 });
    // 失败请求：token 记 0，不写聚合
    await writeRequestLog(db, {
      traceId: 'fail', startedAt: T, endedAt: T, firstChunkAt: null,
      statusCode: 503, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
      keyPk: null, clientKeyPk: null, fallbackCount: 1,
      errorSource: 'all_failed', converterVersion: null, idempotencyKey: null,
      usageMode: 'native', pluginId: null, shape: null,
    });

    const r = await reconcileUsage(db, win);
    // 失败请求不计入，所以仍然平衡
    expect(r.balanced).toBe(true);
    expect(r.detail.requests).toBe(1);
  });

  it('空窗口 → balanced=true 且全 0（不是错误）', async () => {
    const r = await reconcileUsage(db, {
      fromUtc: new Date('2020-01-01T00:00:00Z'),
      toUtc: new Date('2020-01-02T00:00:00Z'),
    });
    expect(r.balanced).toBe(true);
    expect(r.detail.requests).toBe(0);
    expect(r.aggregate.requests).toBe(0);
  });
});

describe('B. 人为制造差异必须能检出', () => {
  /**
   * 这条是关键：只测"正常时平衡"等于没测 ——
   * 一个永远返回 balanced=true 的实现也能通过上一条。
   */
  it('聚合漏写 → balanced=false 且 diff 为负', async () => {
    await logAndAggregate({ traceId: 'a', input: 100, output: 20 });
    // 只写日志不写聚合
    await logAndAggregate({ traceId: 'b', input: 200, output: 40, withAggregate: false });

    const r = await reconcileUsage(db, win);
    expect(r.balanced).toBe(false);
    // 聚合少于明细 → 负值
    expect(r.diff.requests).toBe(-1);
    expect(r.diff.inputTokens).toBe(-200);
    expect(r.verdict).toContain('不一致');
  });

  it('聚合重复写 → balanced=false 且 diff 为正', async () => {
    await logAndAggregate({ traceId: 'a', input: 100, output: 20 });
    // 同一条请求的聚合被写两次
    await incrementRequestStats(db, {
      bucketUtc: T, model: 'm',
      accountPk: '33333333-3333-4333-8333-333333333333',
      clientKeyPk: '22222222-2222-4222-8222-222222222222',
      keyPk: '11111111-1111-4111-8111-111111111111',
      usageMode: 'native', success: true,
      inputTokens: 100, outputTokens: 20, cachedTokens: 0, latencyMs: 100,
    });

    const r = await reconcileUsage(db, win);
    expect(r.balanced).toBe(false);
    // 聚合多于明细 → 正值
    expect(r.diff.requests).toBe(1);
    expect(r.diff.inputTokens).toBe(100);
  });

  it('verdict 明确指出版本方向（正=重复计数，负=漏写）', async () => {
    await logAndAggregate({ traceId: 'a', input: 100, output: 20, withAggregate: false });
    const r = await reconcileUsage(db, win);
    expect(r.verdict).toContain('负值');
    expect(r.verdict).toContain('漏写');
  });

  it('cachedTokens 差异也能检出（不只比 input/output）', async () => {
    /**
     * 注意：两次调用落在**同一个聚合桶**上会累加（incrementRequestStats 是 upsert 累加），
     * 所以这里刻意让聚合写一条、明细写一条，但 cached 值不同 ——
     * 前面用过相同的桶会让数值叠加，diff 算出 +10 那种看不懂的结果。
     */
    await logAndAggregate({ traceId: 'a', input: 100, output: 20, cached: 50 });

    // 用另一个模型名开新桶，避免与上面累加
    await incrementRequestStats(db, {
      bucketUtc: T, model: 'other-model',
      accountPk: '33333333-3333-4333-8333-333333333333',
      clientKeyPk: '22222222-2222-4222-8222-222222222222',
      keyPk: '11111111-1111-4111-8111-111111111111',
      usageMode: 'native', success: true,
      inputTokens: 0, outputTokens: 0, cachedTokens: 10, latencyMs: 1,
    });

    const r = await reconcileUsage(db, win);
    expect(r.balanced).toBe(false);
    // 明细 50，聚合 50+10=60 → diff = +10
    expect(r.diff.cachedTokens).toBe(10);
    // 但 input/output 仍然平衡，证明是**按项独立比对**而不是只在总量上比
    expect(r.diff.inputTokens).toBe(0);
    expect(r.diff.outputTokens).toBe(0);
  });
});

describe('C. 重复转发检测', () => {
  it('首次 + 重放（只有 1 条带 keyPk）→ 不算重复转发', async () => {
    await logAndAggregate({ traceId: 'a', idempotencyKey: 'k1', keyPk: '11111111-1111-4111-8111-111111111111' });
    // 重放记录：没有 keyPk（它没选中候选）
    await logAndAggregate({ traceId: 'b', idempotencyKey: 'k1', keyPk: null });

    const dups = await findDuplicateForwarding(db, win);
    expect(dups).toHaveLength(0);
  });

  /**
   * 判据是"带 keyPk 的日志超过 1 条"，不是"日志总数超过 1 条"。
   * 后者会把正常的首次+重放误报成问题。
   */
  it('同键转发 2 次（2 条都带 keyPk）→ 检出重复转发', async () => {
    await logAndAggregate({ traceId: 'a', idempotencyKey: 'k1', keyPk: '11111111-1111-4111-8111-111111111111' });
    await logAndAggregate({ traceId: 'b', idempotencyKey: 'k1', keyPk: '11111111-1111-4111-8111-111111111111' });

    const dups = await findDuplicateForwarding(db, win);
    expect(dups).toHaveLength(1);
    expect(dups[0]?.idempotencyKey).toBe('k1');
    expect(dups[0]?.forwardedTimes).toBe(2);
    expect(dups[0]?.totalLogs).toBe(2);
  });

  it('无幂等键的请求不参与检测', async () => {
    await logAndAggregate({ traceId: 'a', idempotencyKey: undefined });
    await logAndAggregate({ traceId: 'b', idempotencyKey: undefined });
    const dups = await findDuplicateForwarding(db, win);
    expect(dups).toHaveLength(0);
  });

  it('不同键各自正常', async () => {
    await logAndAggregate({ traceId: 'a', idempotencyKey: 'k1' });
    await logAndAggregate({ traceId: 'b', idempotencyKey: 'k2' });
    expect(await findDuplicateForwarding(db, win)).toHaveLength(0);
  });
});

describe('D. GET /reconcile 端点', () => {
  const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1' };

  it('一致时 alerts 为空', async () => {
    await logAndAggregate({ traceId: 'a', at: new Date() });
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reconcile?from=${new Date(Date.now() - 3600_000).toISOString()}&to=${new Date(Date.now() + 3600_000).toISOString()}`,
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().balanced).toBe(true);
    expect(res.json().alerts).toEqual([]);
    await app.close();
  });

  it('不一致时产生 usage_mismatch 告警', async () => {
    await logAndAggregate({ traceId: 'a', at: new Date(), withAggregate: false });
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reconcile?from=${new Date(Date.now() - 3600_000).toISOString()}&to=${new Date(Date.now() + 3600_000).toISOString()}`,
      headers: ADMIN,
    });
    expect(res.json().balanced).toBe(false);
    expect(res.json().alerts.some((a: { kind: string }) => a.kind === 'usage_mismatch')).toBe(true);
    await app.close();
  });

  it('重复转发产生 duplicate_forwarding 告警', async () => {
    const now = new Date();
    await logAndAggregate({ traceId: 'a', at: now, idempotencyKey: 'dup' });
    await logAndAggregate({ traceId: 'b', at: now, idempotencyKey: 'dup' });
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/reconcile?from=${new Date(Date.now() - 3600_000).toISOString()}&to=${new Date(Date.now() + 3600_000).toISOString()}`,
      headers: ADMIN,
    });
    const alerts = res.json().alerts as Array<{ kind: string; message: string }>;
    expect(alerts.some((a) => a.kind === 'duplicate_forwarding')).toBe(true);
    expect(alerts.find((a) => a.kind === 'duplicate_forwarding')?.message).toContain('dup');
    await app.close();
  });

  it('from >= to → 400', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/reconcile?from=2026-11-06T10:00:00Z&to=2026-11-06T09:00:00Z',
      headers: ADMIN,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('端点受本机边界保护', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/reconcile', headers: { host: 'evil.example' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});
