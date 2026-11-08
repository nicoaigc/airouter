/**
 * /ready 与真实数据库的联通验证（RV-17 + RV-24 的合流）。
 *
 * 已有的 observability.test.ts 用假探针验证「true/false → 200/503」的分支，
 * 但分支对不代表接线对：真实场景是 storage 的 ping() 真的查一次库。
 * 本文件把 buildApp + createPgliteDatabase 串起来，验证这条链真的通。
 */
import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { buildApp } from '@airouter/api';
import { createPgliteDatabase, runMigrations, loadMigrationSql } from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));
const { sqlText: migrationSql } = loadMigrationSql(DRIZZLE_DIR);

describe('/ready 接真实 PG', () => {
  it('库已迁移且可连 → 200 ready / database=ok', async () => {
    const handle = createPgliteDatabase();
    await runMigrations(handle.db, migrationSql);

    const app = await buildApp({ readiness: { database: () => handle.ping() } });
    try {
      const res = await app.inject({ method: 'GET', url: '/ready' });
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('ready');
      expect(res.json().checks.database).toBe('ok');
    } finally {
      await app.close();
      await handle.close();
    }
  }, 30_000);

  it('库关闭后 ping 失败 → 503 degraded / database=unavailable', async () => {
    const handle = createPgliteDatabase();
    await runMigrations(handle.db, migrationSql);

    const app = await buildApp({ readiness: { database: () => handle.ping() } });
    try {
      // 关库后再探：真实反映「依赖没了」
      await handle.close();
      const res = await app.inject({ method: 'GET', url: '/ready' });
      expect(res.statusCode).toBe(503);
      expect(res.json().status).toBe('degraded');
      expect(res.json().checks.database).toBe('unavailable');
    } finally {
      await app.close();
    }
  }, 30_000);
});

/**
 * 探针自身抛异常 → 必须是 503 degraded，绝不能漏成 500。
 *
 * 这条来自一个真实事故：开发脚本里把 `handle.ping()` 误写成
 * `handle.db.ping()`，`/ready` 返回 500 internal_error。
 * 500 会让调度方以为应用有 bug，而真实原因是"依赖不可用"——
 * 两者指向完全不同的排查方向，代价极高。
 */
describe('探针异常必须降级为 degraded，不得漏成 500', () => {
  it('database 探针 throw → 503 + database=unavailable', async () => {
    const app = await buildApp({
      logger: false,
      readiness: {
        database: () => {
          throw new Error('probe exploded');
        },
      },
    });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    const body = res.json() as { status: string; checks: { database: string } };
    expect(body.status).toBe('degraded');
    expect(body.checks.database).toBe('unavailable');
    // 关键：不得把异常原文泄露出去
    expect(res.body).not.toContain('probe exploded');
    await app.close();
  });

  it('database 探针返回 rejected Promise → 同样 503', async () => {
    const app = await buildApp({
      logger: false,
      readiness: { database: () => Promise.reject(new Error('async fail')) },
    });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect((res.json() as { checks: { database: string } }).checks.database).toBe('unavailable');
    await app.close();
  });
});
