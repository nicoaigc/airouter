/**
 * 模型目录拉取与冲突处理（FR-27 / FR-28）。
 *
 * 这组测试的核心不是"能拉到模型"，而是**失败时的行为**：
 *   - 上游挂了 → 保留上一版目录，绝不清空
 *   - 上游返回畸形数据 → 同样保留
 *   - 人工数据 → 绝不被覆盖
 *
 * 这三条才是真正容易做错的地方。"能拉到"是最简单的部分。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import { fetchModelCatalog, mergeCatalog } from '@airouter/catalog';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listCatalogOfAccount,
  listSyncRuns,
  listBindableModels,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import {
  createSupplier,
  addKey,
  createRouteAlias,
  addBinding,
  listRouteAliases,
} from '@airouter/admin';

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

/** 构造一个 mock fetch，返回指定的状态与 body */
function mockFetch(opts: {
  status?: number;
  body?: unknown;
  rawBody?: string;
  throwErr?: 'timeout' | 'network';
  delayMs?: number;
}): typeof fetch {
  return (async () => {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.throwErr === 'timeout') {
      const e = new Error('timeout');
      e.name = 'TimeoutError';
      throw e;
    }
    if (opts.throwErr === 'network') throw new Error('ECONNREFUSED');

    const text = opts.rawBody ?? JSON.stringify(opts.body ?? { data: [] });
    const status = opts.status ?? 200;

    return new Response(text, {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

const modelsBody = (ids: string[]) => ({
  object: 'list',
  data: ids.map((id) => ({ id, object: 'model', created: 1, owned_by: 'test' })),
});

describe('A. fetchModelCatalog（纯拉取层）', () => {
  it('正常返回模型 id 列表并去重', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer',
      secret: 'sk-x',
      fetchImpl: mockFetch({ body: modelsBody(['m1', 'm2', 'm1']) }),
    });
    expect(r.ok).toBe(true);
    expect(r.modelIds).toEqual(['m1', 'm2']);
  });

  it('固定拼 /v1/models 路径，不接受外部指定', async () => {
    let calledUrl = '';
    const impl = (async (url: string) => {
      calledUrl = String(url);
      return new Response(JSON.stringify(modelsBody(['m'])), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer',
      secret: 'sk-x',
      fetchImpl: impl,
    });
    expect(calledUrl).toBe('https://api.example.com/v1/models');
  });

  it('超时 → errorCode=timeout', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ throwErr: 'timeout' }),
    });
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('timeout');
  });

  it('网络错误 → errorCode=network', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ throwErr: 'network' }),
    });
    expect(r.errorCode).toBe('network');
  });

  it('非 2xx → errorCode=http_error 且带状态码', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ status: 401, body: { error: 'bad key' } }),
    });
    expect(r.errorCode).toBe('http_error');
    expect(r.httpStatus).toBe(401);
  });

  it('3xx 不跟随（SSRF 绕过）', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ status: 302, body: {} }),
    });
    expect(r.errorCode).toBe('http_error');
    expect(r.message).toContain('redirect');
  });

  it('畸形 JSON → errorCode=invalid_json', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ rawBody: '{not json' }),
    });
    expect(r.errorCode).toBe('invalid_json');
  });

  it('schema 不符 → errorCode=schema_invalid', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ body: { wrong: 'shape' } }),
    });
    expect(r.errorCode).toBe('schema_invalid');
  });

  it('空目录 → errorCode=empty_catalog（不能当成"删光"）', async () => {
    const r = await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'bearer', secret: 'x',
      fetchImpl: mockFetch({ body: modelsBody([]) }),
    });
    expect(r.errorCode).toBe('empty_catalog');
  });

  it('认证风格 x-api-key 时用对应头', async () => {
    let headers: Record<string, string> = {};
    const impl = (async (_u: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>;
      return new Response(JSON.stringify(modelsBody(['m'])), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchModelCatalog({
      baseUrl: 'https://api.example.com/v1',
      authStyle: 'x-api-key', secret: 'sk-ant',
      fetchImpl: impl,
    });
    expect(headers['x-api-key']).toBe('sk-ant');
    expect(headers.authorization).toBeUndefined();
  });
});

describe('B. mergeCatalog（纯合并逻辑）', () => {
  const at = new Date('2026-11-06T00:00:00Z');
  const mkRow = (realModel: string, source: string, status = 'active') => ({
    catalogPk: `pk-${realModel}`,
    accountPk: 'acc',
    realModel,
    displayName: realModel,
    source: source as 'discovered' | 'manual' | 'legacy',
    status: status as 'active' | 'unavailable',
    lastSeenAt: at,
  });

  it('新模型被加入', () => {
    const r = mergeCatalog({
      existing: [], fetchedIds: ['a', 'b'], accountPk: 'acc', atUtc: at,
    });
    expect(r.added).toBe(2);
    expect(r.rows.map((x) => x.realModel)).toEqual(['a', 'b']);
  });

  it('消失的 discovered 模型标 unavailable，不物理删除', () => {
    const r = mergeCatalog({
      existing: [mkRow('a', 'discovered'), mkRow('gone', 'discovered')],
      fetchedIds: ['a'],
      accountPk: 'acc',
      atUtc: at,
    });
    expect(r.unavailable).toBe(1);
    // 仍然在结果里（只改 status）
    expect(r.rows.find((x) => x.realModel === 'gone')?.status).toBe('unavailable');
  });

  /**
   * 这条是 FR-28 的硬要求：人工数据绝不被覆盖。
   * 使用者手填的显示名不该被上游的 id 冲掉。
   */
  it('manual 行不被覆盖，且同 id 冲突进 conflicts', () => {
    const r = mergeCatalog({
      existing: [mkRow('a', 'manual')],
      fetchedIds: ['a'],
      accountPk: 'acc',
      atUtc: at,
    });
    expect(r.conflicts).toContain('a');
    // 仍是 manual，没有被改成 discovered
    expect(r.rows.find((x) => x.realModel === 'a')?.source).toBe('manual');
  });

  it('legacy 行同样不被覆盖', () => {
    const r = mergeCatalog({
      existing: [mkRow('a', 'legacy')],
      fetchedIds: ['a'],
      accountPk: 'acc',
      atUtc: at,
    });
    expect(r.rows.find((x) => x.realModel === 'a')?.source).toBe('legacy');
  });

  it('新行的 catalogPk 为空串（由 storage 生成 uuid）', () => {
    const r = mergeCatalog({ existing: [], fetchedIds: ['new'], accountPk: 'acc', atUtc: at });
    expect(r.rows[0]?.catalogPk).toBe('');
  });
});

describe('C. HTTP 端点：成功路径', () => {
  const ADMIN = (extra: Record<string, string> = {}) => ({
    host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json', ...extra,
  });

  async function seedAccount(): Promise<string> {
    const acc = await createSupplier(db, {
      name: 'acc1', providerType: 'openai_compatible', openaiBaseUrl: 'https://api.example.com/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-catalog-0001' });
    return acc.accountPk;
  }

  it('手动刷新写入 3 条 discovered，且 bindings 不变', async () => {
    const accountPk = await seedAccount();
    await createRouteAlias(db, { alias: 'a' });
    await addBinding(db, 'a', { accountPk, realModel: 'existing-model' });
    const beforeBindings = (await listRouteAliases(db)).find((x) => x.alias === 'a')?.bindingCount;

    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1', 'm2', 'm3']) }),
    });

    const res = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().results[0].ok).toBe(true);
    expect(res.json().results[0].added).toBe(3);

    const catalog = await listCatalogOfAccount(db, accountPk);
    expect(catalog).toHaveLength(3);
    expect(catalog.every((c) => c.source === 'discovered')).toBe(true);

    // FR-27 验收：目录刷新不改绑定表
    const afterBindings = (await listRouteAliases(db)).find((x) => x.alias === 'a')?.bindingCount;
    expect(afterBindings).toBe(beforeBindings);
    await app.close();
  });

  it('刷新两次：第二次 unchanged，不重复插入', async () => {
    const accountPk = await seedAccount();
    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1', 'm2']) }),
    });

    await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });
    const second = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });

    expect(second.json().results[0].added).toBe(0);
    expect(second.json().results[0].unchanged).toBe(2);
    expect(await listCatalogOfAccount(db, accountPk)).toHaveLength(2);
    await app.close();
  });

  it('模型消失后标 unavailable，仍留在目录里', async () => {
    const accountPk = await seedAccount();

    const app1 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1', 'm2']) }),
    });
    await app1.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });
    await app1.close();

    const app2 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1']) }),
    });
    await app2.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });

    const catalog = await listCatalogOfAccount(db, accountPk);
    // 不物理删除：仍然是 2 条
    expect(catalog).toHaveLength(2);
    expect(catalog.find((c) => c.realModel === 'm2')?.status).toBe('unavailable');
    await app2.close();
  });

  it('下线模型不出现在可绑定列表（FR-28）', async () => {
    const accountPk = await seedAccount();
    const app1 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1', 'm2']) }),
    });
    await app1.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });
    await app1.close();

    const app2 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1']) }),
    });
    await app2.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });

    const bindable = await listBindableModels(db, accountPk);
    expect(bindable.map((b) => b.realModel)).toEqual(['m1']);
    await app2.close();
  });

  /**
   * ── HTTP 层的 `bindable=1`（D-49 智能路由「选模型」的数据源）──
   *
   * 上面几条测的是仓储函数，而界面拿数据走的是这个端点。两者之间有一层
   * 容易被忽略的分支：`accountPk && bindable === '1'` 才走 `listBindableModels`，
   * 少写一个参数就会静默落到"全量目录"那一支 —— 前端于是把**别的账户**
   * 的模型也列出来，人挑一个绑到这个账户上，选路必然 404。
   * 所以这里三条一起钉：花式参数必须命中同一支、下线模型不出现、
   * 且不带 `accountPk` 时**不能**假装是 bindable 结果。
   */
  it('HTTP `bindable=1` 只给 active，单账户视图则给全部（含下线）', async () => {
    /**
     * ── 两个分支必须给出**不同**结果，这条测试才有意义 ──
     *
     * 初版这条用例只断言 bindable 返回 ['m1']。但那个账户恰好只有 m1 是
     * active，于是"把 `bindable === '1'` 这个判断整个删掉"照样全绿 ——
     * 变异存活，说明用例没测到分支差异。
     *
     * 现在同时断言两条路径：
     *   · `?accountPk=X&bindable=1` → ['m1']（下线的不出现，FR-28）
     *   · `?accountPk=X`            → ['m1', 'm2']（单账户全量视图，m2 标 unavailable）
     * 一旦 `bindable` 判断被删，第一行就会变成两条，"挑一个别的账户才有的
     * 模型"这个真实故障才被拦住。
     */
    const accountPk = await seedAccount();
    const app1 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1', 'm2']) }),
    });
    await app1.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });
    await app1.close();

    /** 第二次只报 m1 → m2 变 unavailable */
    const app2 = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1']) }),
    });
    await app2.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });

    const bindableRes = await app2.inject({
      method: 'GET',
      url: `/api/v1/admin/model-catalog?accountPk=${accountPk}&bindable=1`,
      headers: ADMIN(),
    });
    expect(bindableRes.statusCode).toBe(200);
    const bindableBody = bindableRes.json() as { data: Array<{ realModel: string }>; mode: string };
    expect(bindableBody.mode).toBe('bindable');
    expect(bindableBody.data.map((d) => d.realModel)).toEqual(['m1']);

    const accountRes = await app2.inject({
      method: 'GET',
      url: `/api/v1/admin/model-catalog?accountPk=${accountPk}`,
      headers: ADMIN(),
    });
    expect(accountRes.statusCode).toBe(200);
    const accountBody = accountRes.json() as {
      data: Array<{ realModel: string; status: string }>; mode: string;
    };
    expect(accountBody.mode).toBe('account');
    expect(accountBody.data.map((d) => d.realModel)).toEqual(['m1', 'm2']);
    expect(accountBody.data.find((d) => d.realModel === 'm2')?.status).toBe('unavailable');

    await app2.close();
  });

  it('`bindable=1` 缺 accountPk 时退到全量视图，不冒充 bindable', async () => {
    /**
     * 这是个**契约**而不是实现细节：前端靠 `mode` 判断拿到的是不是
     * "该账户可绑定的"。若服务端在缺参数时也回 `mode: 'bindable'`，
     * 前端会以为这份（全量的）清单属于当前账户。
     */
    const accountPk = await seedAccount();
    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m1']) }),
    });
    await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN(), payload: {},
    });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/model-catalog?bindable=1', headers: ADMIN(),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { mode: string }).mode).toBe('all');
    await app.close();
  });
});

describe('D. HTTP 端点：失败必须保留上一版（最关键）', () => {
  const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

  async function seedWithCatalog(): Promise<string> {
    const acc = await createSupplier(db, {
      name: 'acc', providerType: 'openai_compatible', openaiBaseUrl: 'https://api.example.com/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-c  -0001' });

    // 先成功刷新一次，建立目录
    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['keep-1', 'keep-2']) }),
    });
    await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${acc.accountPk}`,
      headers: ADMIN, payload: {},
    });
    await app.close();
    return acc.accountPk;
  }

  /**
   * 这条是整个 FR-27 里最容易做错的地方。
   * 自然的写法是"先删后插"，一次网络抖动就会把目录清空，
   * 使用者看到"模型全没了"会以为配置丢了。
   */
  it('上游超时 → 目录保持不变', async () => {
    const accountPk = await seedWithCatalog();
    const before = await listCatalogOfAccount(db, accountPk);
    expect(before).toHaveLength(2);

    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ throwErr: 'timeout' }),
    });
    const res = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });

    expect(res.json().results[0].ok).toBe(false);
    expect(res.json().results[0].errorCode).toBe('timeout');

    const after = await listCatalogOfAccount(db, accountPk);
    // 核心断言：目录一条不少
    expect(after).toHaveLength(2);
    expect(after.map((c) => c.realModel).sort()).toEqual(['keep-1', 'keep-2']);
    await app.close();
  });

  it('上游返回畸形 JSON → 目录保持不变，且记 failed 的 sync_run', async () => {
    const accountPk = await seedWithCatalog();
    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ rawBody: '{oops' }),
    });

    const res = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });
    expect(res.json().results[0].errorCode).toBe('invalid_json');
    expect(await listCatalogOfAccount(db, accountPk)).toHaveLength(2);

    // 失败也要留痕，否则"从没刷过"与"一直失败"分不清
    const runs = await listSyncRuns(db, { accountPk });
    expect(runs.some((r) => r.result === 'failed' && r.errorCode === 'invalid_json')).toBe(true);
    await app.close();
  });

  it('上游 401 → 目录保持不变，sync_run 记 http_error', async () => {
    const accountPk = await seedWithCatalog();
    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ status: 401, body: { error: 'bad' } }),
    });

    const res = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });
    expect(res.json().results[0].errorCode).toBe('http_error');
    expect(await listCatalogOfAccount(db, accountPk)).toHaveLength(2);

    const runs = await listSyncRuns(db, { accountPk });
    expect(runs[0]?.errorCode).toBe('http_error');
    await app.close();
  });

  it('上游返回空列表 → 不清空（empty_catalog 是错误而非"删光"）', async () => {
    const accountPk = await seedWithCatalog();
    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody([]) }),
    });

    await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${accountPk}`,
      headers: ADMIN, payload: {},
    });
    expect(await listCatalogOfAccount(db, accountPk)).toHaveLength(2);
    await app.close();
  });
});

describe('E. 端点边界', () => {
  const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

  it('GET /model-catalog 返回空数组（不是错误）', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/model-catalog', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual([]);
    await app.close();
  });

  it('刷新不存在的账户 → 404', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/model-catalog/refresh?accountPk=00000000-0000-4000-8000-000000000000',
      headers: ADMIN, payload: {},
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('sync-runs 按时间倒序', async () => {
    const acc = await createSupplier(db, {
      name: 'a', providerType: 'p', openaiBaseUrl: 'https://api.example.com/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-x-0001' });

    const app = await buildApp({
      logger: false, database: db,
      catalogFetchImpl: mockFetch({ body: modelsBody(['m']) }),
    });
    for (let i = 0; i < 3; i++) {
      await app.inject({
        method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${acc.accountPk}`,
        headers: ADMIN, payload: {},
      });
    }
    const res = await app.inject({
      method: 'GET', url: `/api/v1/admin/model-catalog/sync-runs?accountPk=${acc.accountPk}`,
      headers: ADMIN,
    });
    const runs = res.json().data as Array<{ startedAt: string }>;
    expect(runs).toHaveLength(3);
    // 倒序：第一条不早于第二条
    expect(new Date(runs[0]!.startedAt).getTime())
      .toBeGreaterThanOrEqual(new Date(runs[1]!.startedAt).getTime());
    await app.close();
  });

  it('目录端点受本机边界保护', async () => {
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/model-catalog', headers: { host: 'evil.example' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });
});

describe('F. 手动登记目录条目', () => {
  const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

  async function newAccount(name = 'volc'): Promise<{ accountPk: string }> {
    return createSupplier(db, {
      name,
      providerType: 'openai_compatible',
      openaiBaseUrl: 'https://ark.example.com/api/plan/v3',
    });
  }

  it('POST /model-catalog 写入 manual 条目，立即可绑定', async () => {
    const acc = await newAccount();
    const app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk: acc.accountPk, realModel: 'ark-code-latest', displayName: '火山代码' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      realModel: 'ark-code-latest', displayName: '火山代码', source: 'manual', status: 'active',
    });

    const rows = await listCatalogOfAccount(db, acc.accountPk);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe('manual');
    expect(await listBindableModels(db, acc.accountPk)).toEqual([
      expect.objectContaining({ realModel: 'ark-code-latest', displayName: '火山代码' }),
    ]);
    await app.close();
  });

  it('manual 条目在自动刷新后保留，显示名不被覆盖', async () => {
    const acc = await newAccount();
    await addKey(db, acc.accountPk, { secret: 'sk-x-0001' });
    const fetchImpl = mockFetch({ body: modelsBody(['upstream-only']) });
    const app = await buildApp({ logger: false, database: db, catalogFetchImpl: fetchImpl });

    // 先拉一条 discovered，再登记 manual —— 形成混合目录，刷新才会真正执行
    // （纯 manual 目录现在会被跳过，那由 G 组负责验证）
    await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${acc.accountPk}`,
      headers: ADMIN, payload: {},
    });
    await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk: acc.accountPk, realModel: 'ark-code-latest', displayName: '人工名' },
    });
    const refresh = await app.inject({
      method: 'POST', url: `/api/v1/admin/model-catalog/refresh?accountPk=${acc.accountPk}`,
      headers: ADMIN, payload: {},
    });
    expect(refresh.json().results[0]!.ok).toBe(true);

    const rows = await listCatalogOfAccount(db, acc.accountPk);
    expect(rows.map((r) => r.realModel).sort()).toEqual(['ark-code-latest', 'upstream-only']);
    const manual = rows.find((r) => r.realModel === 'ark-code-latest')!;
    expect(manual.source).toBe('manual');
    expect(manual.displayName).toBe('人工名');
    await app.close();
  });

  it('同账户同 ID 重复登记是更新，不产生第二行', async () => {
    const acc = await newAccount();
    const app = await buildApp({ logger: false, database: db });
    const payload = { accountPk: acc.accountPk, realModel: 'ark-code-latest' };
    const first = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { ...payload, displayName: '旧名' },
    });
    const second = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { ...payload, displayName: '新名' },
    });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);

    const rows = await listCatalogOfAccount(db, acc.accountPk);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.displayName).toBe('新名');
    expect(rows[0]!.catalogPk).toBe(first.json().catalogPk);
    await app.close();
  });

  it('DELETE 撤销条目；账户不匹配则 404 且条目仍在', async () => {
    const acc = await newAccount();
    const other = await newAccount('other');
    const app = await buildApp({ logger: false, database: db });
    const created = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk: acc.accountPk, realModel: 'ark-code-latest' },
    });
    const { catalogPk } = created.json() as { catalogPk: string };

    const wrong = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/model-catalog/${catalogPk}?accountPk=${other.accountPk}`,
      headers: ADMIN,
    });
    expect(wrong.statusCode).toBe(404);
    expect(await listCatalogOfAccount(db, acc.accountPk)).toHaveLength(1);

    const ok = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/model-catalog/${catalogPk}?accountPk=${acc.accountPk}`,
      headers: ADMIN,
    });
    expect(ok.statusCode).toBe(200);
    expect(await listCatalogOfAccount(db, acc.accountPk)).toHaveLength(0);
    await app.close();
  });

  it('边界：账户不存在 404 / body 非法 400 / 非本机 403', async () => {
    const app = await buildApp({ logger: false, database: db });
    const notFound = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk: '00000000-0000-4000-8000-000000000000', realModel: 'm' },
    });
    expect(notFound.statusCode).toBe(404);

    const bad = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog', headers: ADMIN,
      payload: { accountPk: 'not-a-uuid', realModel: '' },
    });
    expect(bad.statusCode).toBe(400);

    const forbidden = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog',
      headers: { host: 'evil.example' }, payload: {},
    });
    expect(forbidden.statusCode).toBe(403);
    await app.close();
  });
});

