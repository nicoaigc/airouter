/**
 * 账户级熔断策略：落库 + 真正接入数据面熔断。
 *
 * 单独成文件：熔断策略跨 contracts / storage / admin / api / core 五层，
 * 混进 fault-tolerance.test.ts 会让那组"投递路径"用例的意图变模糊。
 *
 * 核心断言不是"PATCH 返回 200"，而是：
 *  - 配置真的落库并能在列表回显；
 *  - 已存在的 Key 在 PATCH 后**立即**用上新策略（快照刷新接通）；
 *  - 关闭熔断后冻结状态被清掉，不再拒绝请求。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import type { CircuitBreaker } from '@airouter/core';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { createSupplier, addKey } from '@airouter/admin';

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

const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

function breakerOf(app: FastifyInstance): CircuitBreaker {
  return (app as unknown as { circuitBreaker: CircuitBreaker }).circuitBreaker;
}

const CUSTOM = {
  enabled: true,
  transientFreezeSeconds: 300,
  failureThreshold: 3,
  escalationFreezeSeconds: 600,
  successThreshold: 2,
};

async function newSupplier(): Promise<string> {
  const acc = await createSupplier(db, {
    name: 'policy-supplier',
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://upstream.example.com/v1',
  });
  return acc.accountPk;
}

describe('账户级熔断策略配置', () => {
  it('PATCH 落库，列表回显；null 清除后回到默认', async () => {
    const accountPk = await newSupplier();
    const app = await buildApp({ logger: false, database: db });

    const patched = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/suppliers/${accountPk}`, headers: ADMIN,
      payload: { circuitPolicy: CUSTOM },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().circuitPolicy).toEqual(CUSTOM);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/admin/suppliers', headers: ADMIN });
    expect(listed.json().find((r: { accountPk: string }) => r.accountPk === accountPk).circuitPolicy)
      .toEqual(CUSTOM);

    const cleared = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/suppliers/${accountPk}`, headers: ADMIN,
      payload: { circuitPolicy: null },
    });
    expect(cleared.json().circuitPolicy).toBeNull();
    await app.close();
  });

  it('超出范围的冻结秒数被 400 拒绝，不落库', async () => {
    const accountPk = await newSupplier();
    const app = await buildApp({ logger: false, database: db });

    const res = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/suppliers/${accountPk}`, headers: ADMIN,
      payload: { circuitPolicy: { ...CUSTOM, transientFreezeSeconds: 0 } },
    });
    expect(res.statusCode).toBe(400);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/admin/suppliers', headers: ADMIN });
    expect(listed.json().find((r: { accountPk: string }) => r.accountPk === accountPk).circuitPolicy)
      .toBeNull();
    await app.close();
  });

  it('修改已存在 Key 的策略立即生效；关闭熔断后不再冻结', async () => {
    const accountPk = await newSupplier();
    const key = await addKey(db, accountPk, { secret: 'sk-policy-0001' });
    const app = await buildApp({ logger: false, database: db });
    const breaker = breakerOf(app);

    expect(breaker.policyFor(key.keyPk).freezeDurations.transient).toBe(60_000);

    const patched = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/suppliers/${accountPk}`, headers: ADMIN,
      payload: { circuitPolicy: CUSTOM },
    });
    expect(patched.statusCode).toBe(200);
    // 核心断言：不用重建 app，已加载的 breaker 立刻用上新策略
    expect(breaker.policyFor(key.keyPk).freezeDurations.transient).toBe(300_000);
    expect(breaker.policyFor(key.keyPk).failureThreshold).toBe(3);

    breaker.recordFailure(key.keyPk, 'model-a', 'transient');
    const decision = breaker.decide(key.keyPk, 'model-a');
    expect(decision.allow).toBe(false);
    expect(decision.retryAfterMs).toBeGreaterThan(290_000);

    const disabled = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/suppliers/${accountPk}`, headers: ADMIN,
      payload: { circuitPolicy: { ...CUSTOM, enabled: false } },
    });
    expect(disabled.statusCode).toBe(200);
    expect(breaker.decide(key.keyPk, 'model-a').allow).toBe(true);
    expect(breaker.snapshot(key.keyPk, 'model-a').failures).toBe(0);
    await app.close();
  });

  it('策略先配好、后新增的 Key 也纳入快照', async () => {
    const accountPk = await newSupplier();
    const app = await buildApp({ logger: false, database: db });
    await app.inject({
      method: 'PATCH', url: `/api/v1/admin/suppliers/${accountPk}`, headers: ADMIN,
      payload: { circuitPolicy: CUSTOM },
    });

    const added = await app.inject({
      method: 'POST', url: `/api/v1/admin/suppliers/${accountPk}/keys`, headers: ADMIN,
      payload: { secret: 'sk-late-00001' },
    });
    expect(added.statusCode).toBe(201);
    expect(breakerOf(app).policyFor(added.json().keyPk).freezeDurations.transient).toBe(300_000);
    await app.close();
  });
});
