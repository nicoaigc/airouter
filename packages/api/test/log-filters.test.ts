/**
 * GET /logs 的供应商与模型筛选。
 *
 * 这两个筛选必须走后端而不是前端本地过滤：列表是服务端分页的，
 * 本地只筛当前页会得到"筛完只剩 2 条"的假象，而真实结果散落在各页里。
 *
 * 重点覆盖：
 *  - 账户按 UUID 精确筛（不是按会变的显示名）；
 *  - 模型匹配别名**或**真实模型，大小写不敏感；
 *  - LIKE 通配符当字面量（模型名里带 `_` / `%` 是常态）；
 *  - 筛选后 total 与 data 同源（分页条不能显示全表总数）；
 *  - 非法参数 400。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import type { FastifyInstance } from 'fastify';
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
const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

const ACC_A = '11111111-1111-4111-8111-111111111111';
const ACC_B = '22222222-2222-4222-8222-222222222222';

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
  app = await buildApp({ logger: false, database: db });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

beforeEach(async () => {
  await truncateAllTables(db);
});

interface LogSeed {
  traceId: string;
  accountPk: string | null;
  model?: string | null;
  realModel?: string | null;
  statusCode?: number;
  at: string;
}

async function seedLog(s: LogSeed): Promise<void> {
  const at = new Date(s.at);
  await writeRequestLog(db, {
    traceId: s.traceId,
    startedAt: at,
    endedAt: at,
    statusCode: s.statusCode ?? 200,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    keyPk: null,
    clientKeyPk: null,
    accountPk: s.accountPk,
    accountName: s.accountPk === ACC_A ? '火山' : s.accountPk === ACC_B ? '豆包' : null,
    model: s.model ?? null,
    realModel: s.realModel ?? null,
    fallbackCount: 0,
    errorSource: null,
    converterVersion: null,
    idempotencyKey: null,
    usageMode: 'native',
    pluginId: null,
    shape: null,
  });
}

async function seedAll(): Promise<void> {
  await seedLog({ traceId: 't1', accountPk: ACC_A, model: 'ai/glm-5.3-flash', realModel: 'zai_glm-5.3-flash', at: '2026-11-20T09:00:00Z' });
  await seedLog({ traceId: 't2', accountPk: ACC_B, model: 'gpt-4o', realModel: 'gpt-4o-2024', at: '2026-11-20T09:01:00Z' });
  await seedLog({ traceId: 't3', accountPk: null, model: 'ai/GLM-5.3-pro', realModel: null, statusCode: 503, at: '2026-11-20T09:02:00Z' });
  await seedLog({ traceId: 't4', accountPk: ACC_A, model: 'claude_3_sonnet', realModel: 'claude-3-sonnet', at: '2026-11-20T09:03:00Z' });
}

async function getLogs(query: Record<string, string | number>): Promise<{ rows: Array<{ traceId: string }>; total: number; status: number }> {
  // Fastify inject 的 query 只收字符串；把 number 统一转成字符串再传
  const q: Record<string, string> = Object.fromEntries(
    Object.entries(query).map(([k, v]) => [k, String(v)]),
  );
  const res = await app.inject({ method: 'GET', url: '/api/v1/admin/logs', headers: ADMIN, query: q });
  const body = res.json<{ data?: Array<{ traceId: string }>; total?: number }>();
  return { rows: body.data ?? [], total: body.total ?? 0, status: res.statusCode };
}

describe('日志按供应商筛选', () => {
  it('按 accountPk 精确匹配，total 与结果同源', async () => {
    await seedAll();
    const r = await getLogs({ accountPk: ACC_A });
    expect(r.status).toBe(200);
    expect(r.rows.map((x) => x.traceId).sort()).toEqual(['t1', 't4']);
    expect(r.total).toBe(2);
  });

  it('未归属（accountPk 为 null）的请求不会被任何供应商筛中', async () => {
    await seedAll();
    const r = await getLogs({ accountPk: ACC_B, errorSource: 'all_failed' });
    expect(r.rows).toHaveLength(0);
    expect(r.total).toBe(0);
  });

  it('非法 accountPk 返回 400', async () => {
    const r = await getLogs({ accountPk: 'not-a-uuid' });
    expect(r.status).toBe(400);
  });
});

describe('日志按模型筛选', () => {
  it('别名与真实模型任一命中，且大小写不敏感', async () => {
    await seedAll();
    // t1: 别名 ai/glm-5.3-flash + 真实 zai_glm-5.3-flash；t3: 别名 ai/GLM-5.3-pro
    const byAlias = await getLogs({ model: 'glm-5.3' });
    expect(byAlias.rows.map((x) => x.traceId).sort()).toEqual(['t1', 't3']);
    expect(byAlias.total).toBe(2);

    // 真实模型单独也能命中
    const byReal = await getLogs({ model: 'zai_glm' });
    expect(byReal.rows.map((x) => x.traceId)).toEqual(['t1']);
  });

  it('通配符字符按字面量匹配，不把整张表捞出来', async () => {
    await seedAll();
    // 只有 t4 的别名含下划线；若 '_' 被当通配符，t1/t2/t3 也会中招
    const byUnderscore = await getLogs({ model: 'claude_3' });
    expect(byUnderscore.rows.map((x) => x.traceId)).toEqual(['t4']);

    await seedLog({ traceId: 't5', accountPk: ACC_B, model: 'gpt-50%', realModel: null, at: '2026-11-20T09:04:00Z' });
    const byPercent = await getLogs({ model: '50%' });
    expect(byPercent.rows.map((x) => x.traceId)).toEqual(['t5']);
  });

  it('超长 model 返回 400', async () => {
    const r = await getLogs({ model: 'x'.repeat(201) });
    expect(r.status).toBe(400);
  });
});

describe('筛选组合与分页', () => {
  it('账户 + 模型 + 状态码串联，offset 分页的 total 仍是筛选后总数', async () => {
    await seedAll();
    const r = await getLogs({ accountPk: ACC_A, model: 'glm', status: 200, limit: 1, offset: 0 });
    expect(r.rows.map((x) => x.traceId)).toEqual(['t1']);
    expect(r.total).toBe(1);

    const page2 = await getLogs({ accountPk: ACC_A, model: 'glm', status: 200, limit: 1, offset: 1 });
    expect(page2.rows).toHaveLength(0);
    expect(page2.total).toBe(1);
  });
});
