/**
 * 纯人工目录账户的拉取跳过（火山这类没有 /v1/models 的供应商）。
 *
 * 之所以单独成文件而不是并进 catalog.test.ts：那份已经贴着 800 行门禁
 * （NFR-12），再加一组用例就会把门禁弄红。
 *
 * 核心断言不是"返回 skipped"这么简单，而是：
 *  - 真的**没有发出** /v1/models 请求（计数 fetch），不是"发了失败被吞掉"；
 *  - 混合目录 / 空目录不被误判，照常拉取；
 *  - 跳过不记 sync_run —— 没发生拉取就不该留同步历史。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listCatalogOfAccount,
  listSyncRuns,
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

const modelsBody = (ids: string[]) => ({
  object: 'list',
  data: ids.map((id) => ({ id, object: 'model', created: 1, owned_by: 'test' })),
});

/** 建一个火山式账户：有 base_url 与 key，但上游根本没有 /v1/models。 */
async function newVolcAccount(name = 'volc'): Promise<string> {
  const acc = await createSupplier(db, {
    name,
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://ark.example.com/api/plan/v3',
  });
  await addKey(db, acc.accountPk, { secret: 'sk-volc-0001' });
  return acc.accountPk;
}

/** 计数 fetch：记录真实发出的 /v1/models 请求数。 */
function countingFetch(ids: string[]): { impl: typeof fetch; count: () => number } {
  let calls = 0;
  const impl = (async () => {
    calls += 1;
    return new Response(JSON.stringify(modelsBody(ids)), { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, count: () => calls };
}

describe('纯人工目录跳过拉取', () => {
  it('纯 manual 目录：刷新返回 skipped，根本不发 /v1/models 请求，不记 sync_run', async () => {
    const accountPk = await newVolcAccount();
    const app = await buildApp({ logger: false, database: db });
    await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk, realModel: 'ark-code-latest', displayName: '火山代码' },
    });
    const { impl, count } = countingFetch(['upstream-only']);
    const app2 = await buildApp({ logger: false, database: db, catalogFetchImpl: impl });

    const res = await app2.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results[0]).toMatchObject({ ok: true, skipped: true });
    expect(res.json().summary).toMatchObject({ ok: 0, skipped: 1, failed: 0 });
    // 核心断言：一次请求都没发——不是"发了失败被吞掉"
    expect(count()).toBe(0);

    const rows = await listCatalogOfAccount(db, accountPk);
    expect(rows.map((r) => r.realModel)).toEqual(['ark-code-latest']);
    expect(await listSyncRuns(db, { accountPk })).toHaveLength(0);
    await app.close();
    await app2.close();
  });

  it('混合目录（manual + discovered）：照常拉取，manual 不被覆盖', async () => {
    const accountPk = await newVolcAccount();

    // 先拉一次得到 discovered 条目
    const app1 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: countingFetch(['upstream-model']).impl,
    });
    await app1.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });
    await app1.close();

    // 再手动登记一条，形成混合目录
    const app2 = await buildApp({ logger: false, database: db });
    await app2.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk, realModel: 'ark-code-latest', displayName: '人工名' },
    });
    await app2.close();

    // 混合目录刷新：应走真实拉取，不跳过
    const { impl, count } = countingFetch(['upstream-model', 'new-upstream']);
    const app3 = await buildApp({ logger: false, database: db, catalogFetchImpl: impl });
    const res = await app3.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });

    expect(res.json().results[0]).toMatchObject({ ok: true });
    expect(res.json().results[0].skipped).not.toBe(true);
    expect(count()).toBe(1);

    const rows = await listCatalogOfAccount(db, accountPk);
    expect(rows.find((r) => r.realModel === 'ark-code-latest')).toMatchObject({
      source: 'manual', displayName: '人工名',
    });
    expect(rows.find((r) => r.realModel === 'new-upstream')?.source).toBe('discovered');
    await app3.close();
  });

  it('空目录账户：照常首拉，不被误判为人工目录', async () => {
    const accountPk = await newVolcAccount();
    const { impl, count } = countingFetch(['first-model']);
    const app = await buildApp({ logger: false, database: db, catalogFetchImpl: impl });

    const res = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });

    expect(res.json().results[0]).toMatchObject({ ok: true, added: 1 });
    expect(res.json().results[0].skipped).not.toBe(true);
    expect(count()).toBe(1);
    expect(await listSyncRuns(db, { accountPk })).toHaveLength(1);
    await app.close();
  });

  it('批量刷新：纯人工账户被跳过，其他账户照常拉取，summary 分别计数', async () => {
    const volcPk = await newVolcAccount('volc');
    const normalPk = await newVolcAccount('normal');
    const app = await buildApp({ logger: false, database: db });

    // 只给火山登记 manual 条目；normal 保持空目录
    await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk: volcPk, realModel: 'ark-code-latest' },
    });
    const { impl, count } = countingFetch(['normal-model']);
    const app2 = await buildApp({ logger: false, database: db, catalogFetchImpl: impl });

    const res = await app2.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog/refresh', headers: ADMIN, payload: {},
    });

    const body = res.json();
    expect(body.summary).toMatchObject({ total: 2, ok: 1, skipped: 1, failed: 0 });
    const volcResult = body.results.find((r: { accountPk: string }) => r.accountPk === volcPk);
    const normalResult = body.results.find((r: { accountPk: string }) => r.accountPk === normalPk);
    expect(volcResult).toMatchObject({ skipped: true });
    expect(normalResult).toMatchObject({ ok: true, added: 1 });
    // 两个账户里只有 normal 发了请求
    expect(count()).toBe(1);
    await app.close();
    await app2.close();
  });
});
