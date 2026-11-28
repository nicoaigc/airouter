/**
 * 一键清除不可用目录条目。
 *
 * 单独成文件而不是并进 catalog.test.ts：那份贴着 800 行门禁（NFR-12），
 * 而 catalog-manual-skip.test.ts 专注刷新跳过逻辑，这一组是删除语义。
 *
 * 核心断言：
 *  - 只删 status='unavailable'，active 一个不动；
 *  - 跨账户生效（不是只清当前筛选的那个账户）；
 *  - 来源不参与判断（manual 的不可用条目也清）；
 *  - 静态路由 /model-catalog/unavailable 没有遮蔽单条删除的 :catalogPk 路由；
 *  - 重复调用幂等。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listAllCatalog,
  applyCatalogMerge,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { createSupplier } from '@airouter/admin';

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
const CLEAR_URL = '/api/v1/admin/model-catalog/unavailable';

async function newAccount(name: string): Promise<string> {
  const acc = await createSupplier(db, {
    name,
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://upstream.example.com/v1',
  });
  return acc.accountPk;
}

describe('一键清除不可用目录条目', () => {
  it('只删 unavailable，active 保留；跨账户且不看来源', async () => {
    const accA = await newAccount('a');
    const accB = await newAccount('b');
    const app = await buildApp({ logger: false, database: db });

    // 账户 A：manual 的一可用一不可用
    for (const [realModel, status] of [
      ['keep-active-manual', 'active'],
      ['drop-unavailable-manual', 'unavailable'],
    ] as const) {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
        payload: { accountPk: accA, realModel, status },
      });
      expect(res.statusCode).toBe(201);
    }
    // 账户 B：discovered 的一可用一不可用
    await applyCatalogMerge(db, accB, [
      { realModel: 'keep-active-discovered', displayName: 'k', source: 'discovered', status: 'active', lastSeenAt: new Date() },
      { realModel: 'drop-unavailable-discovered', displayName: 'd', source: 'discovered', status: 'unavailable', lastSeenAt: new Date() },
    ]);

    const res = await app.inject({ method: 'DELETE', url: CLEAR_URL, headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: 2 });

    const rows = await listAllCatalog(db);
    expect(rows.map((r) => r.realModel).sort()).toEqual([
      'keep-active-discovered', 'keep-active-manual',
    ]);
    expect(rows.find((r) => r.realModel === 'keep-active-manual')?.source).toBe('manual');
    expect(rows.find((r) => r.realModel === 'keep-active-discovered')?.source).toBe('discovered');
    await app.close();
  });

  it('重复调用幂等：第二次 removed=0，不报错', async () => {
    const accountPk = await newAccount('idem');
    const app = await buildApp({ logger: false, database: db });
    await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk, realModel: 'gone', status: 'unavailable' },
    });

    expect((await app.inject({ method: 'DELETE', url: CLEAR_URL, headers: ADMIN })).json()).toEqual({ removed: 1 });
    expect((await app.inject({ method: 'DELETE', url: CLEAR_URL, headers: ADMIN })).json()).toEqual({ removed: 0 });
    expect(await listAllCatalog(db)).toHaveLength(0);
    await app.close();
  });

  it('静态路由未遮蔽单条删除：DELETE /model-catalog/:catalogPk 仍可用', async () => {
    const accountPk = await newAccount('single');
    const app = await buildApp({ logger: false, database: db });
    const created = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk, realModel: 'one' },
    });
    const { catalogPk } = created.json();

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/model-catalog/${catalogPk}?accountPk=${accountPk}`,
      headers: ADMIN,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await listAllCatalog(db)).toHaveLength(0);
    await app.close();
  });
});
