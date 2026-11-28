/**
 * 管理面 HTTP 层测试（M1）。
 *
 * 分两类，覆盖的东西完全不同：
 *
 *   A. **边界**：每个新端点都必须被 local-boundary 拦。
 *      这类断言的价值在于「新增端点时不会漏挂」—— RV-10 的教训是
 *      只校验了写方法，结果 GET 管理面可被任意网页读取。
 *      如果只测「业务逻辑对不对」，边界漏一个端点也测不出来。
 *
 *   B. **响应形状**：列表与创建接口的实际 JSON。特别是
 *      明文密钥绝不能出现在任何 GET 响应里 —— 这类断言必须落在
 *      HTTP 层，因为泄漏往往发生在序列化那一刻（库层结构干净，
 *      但 handler 里手写了 `...row` 就漏了）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance;

/** 本机合法写请求：三个条件都满足（Host / 自定义头 / JSON） */
const writeHeaders = { 'x-airouter-local': '1', 'content-type': 'application/json' };

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
  app = await buildApp({ logger: false, database: db });
});

beforeEach(async () => {
  await truncateAllTables(db);
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

async function createSupplierViaHttp(name = 'modelscope') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/admin/suppliers',
    headers: writeHeaders,
    payload: {
      name,
      providerType: 'openai_compatible',
      openaiBaseUrl: 'https://api.example.com/v1',
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { accountPk: string; name: string; keyCount: number; status: string };
}

describe('A. 边界校验覆盖每个管理面端点（RV-10 回归）', () => {
  const cases: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT'; url: string }> = [
    { method: 'GET', url: '/api/v1/admin/suppliers' },
    { method: 'POST', url: '/api/v1/admin/suppliers' },
    { method: 'PATCH', url: '/api/v1/admin/suppliers/00000000-0000-4000-8000-000000000000' },
    { method: 'DELETE', url: '/api/v1/admin/suppliers/00000000-0000-4000-8000-000000000000' },
    { method: 'POST', url: '/api/v1/admin/suppliers/00000000-0000-4000-8000-000000000000/enable' },
    { method: 'GET', url: '/api/v1/admin/suppliers/00000000-0000-4000-8000-000000000000/keys' },
    { method: 'POST', url: '/api/v1/admin/suppliers/00000000-0000-4000-8000-000000000000/keys' },
    { method: 'PATCH', url: '/api/v1/admin/keys/00000000-0000-4000-8000-000000000000' },
    { method: 'DELETE', url: '/api/v1/admin/keys/00000000-0000-4000-8000-000000000000' },
    { method: 'GET', url: '/api/v1/admin/aliases' },
    { method: 'POST', url: '/api/v1/admin/aliases' },
    { method: 'GET', url: '/api/v1/admin/aliases/x/bindings' },
    { method: 'POST', url: '/api/v1/admin/aliases/x/bindings/reorder' },
    { method: 'DELETE', url: '/api/v1/admin/bindings/00000000-0000-4000-8000-000000000000' },
    { method: 'GET', url: '/api/v1/admin/client-keys' },
    { method: 'POST', url: '/api/v1/admin/client-keys' },
    { method: 'GET', url: '/api/v1/admin/provider-types' },
    { method: 'PUT', url: '/api/v1/admin/provider-types' },
  ];

  for (const c of cases) {
    it(`${c.method} ${c.url} —— 伪造 Host 必须 403`, async () => {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        headers: { ...writeHeaders, host: 'evil.example' },
        payload: c.method === 'GET' || c.method === 'DELETE' ? undefined : {},
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('forbidden');
    });
  }

  for (const c of cases.filter((x) => x.method !== 'GET')) {
    it(`${c.method} ${c.url} —— 缺自定义头必须 403`, async () => {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
        payload: {},
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.details.reason).toBe('missing_local_header');
    });
  }

  it('非 JSON Content-Type 的写请求被拒（阻断 no-cors 简单请求）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/suppliers',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'text/plain' },
      payload: '{}',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('non_json_content_type');
  });

  it('跨站 Origin 被拒', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/suppliers',
      headers: { host: '127.0.0.1:39000', origin: 'https://evil.example' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('cross_site_origin');
  });
});

describe('B. 供应商与 Key 的响应形状', () => {
  it('创建 → 列表 → 详情 全链路字段正确', async () => {
    const created = await createSupplierViaHttp();
    expect(created.keyCount).toBe(0);

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/suppliers' });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0].name).toBe('modelscope');

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/suppliers/${created.accountPk}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().accountPk).toBe(created.accountPk);
  });

  it('添加 Key 返回掩码，GET 列表里不含明文', async () => {
    const acc = await createSupplierViaHttp();
    const add = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/suppliers/${acc.accountPk}/keys`,
      headers: writeHeaders,
      payload: { secret: 'sk-ms-httptest-abcdef9999', alias: 'prod' },
    });
    expect(add.statusCode).toBe(201);
    expect(add.json().masked).toBe('sk-ms-****9999');

    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/admin/suppliers/${acc.accountPk}/keys`,
    });
    const text = list.body;
    // 这是本文件最重要的一条断言：明文绝不出现在任何 GET 响应体里
    expect(text).not.toContain('abcdef9999');
    expect(text).not.toContain('secret_plain');
    expect(text).not.toContain('secretPlain');
  });

  it('非法 UUID 路径 → 404，不进业务层', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/suppliers/not-a-uuid' });
    expect(res.statusCode).toBe(404);
  });

  it('重复 Key → 409 且带契约错误体', async () => {
    const acc = await createSupplierViaHttp();
    const payload = { secret: 'sk-ms-dup-check-0001' };
    await app.inject({
      method: 'POST',
      url: `/api/v1/admin/suppliers/${acc.accountPk}/keys`,
      headers: writeHeaders,
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/suppliers/${acc.accountPk}/keys`,
      headers: writeHeaders,
      payload,
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('duplicate');
    expect(typeof second.json().error.trace_id).toBe('string');
  });
});

describe('C. 客户端 Key：明文只出现一次', () => {
  it('创建响应带 secret，且 Cache-Control: no-store', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/client-keys',
      headers: writeHeaders,
      payload: { name: 'claude-code' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json().secret).toMatch(/^sk-airouter-/);
  });

  /**
   * D-61：明文现在**会**出现在列表里（推翻了原先"只显示一次"的口径）。
   *
   * 但有一条边界不能跟着放开：**哈希仍然不出现在任何响应里**。
   * 存明文是为了"能回看"，不是为了把存储实现细节也吐出去 ——
   * 哈希一旦外泄，就成了"可以拿去别处比对"的额外情报，
   * 而它对使用者没有任何用处。
   */
  it('之后的 GET 列表带明文，但仍不含哈希', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/client-keys',
      headers: writeHeaders,
      payload: { name: 'claude-code' },
    });
    const secret = created.json().secret as string;
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/client-keys' });
    expect(list.statusCode).toBe(200);
    const row = list.json()[0];
    expect(row.secretPlain).toBe(secret);
    expect(row.name).toBe('claude-code');
    expect(row.scopes).toEqual([]);
    /* 哈希永不外泄 */
    expect(list.body).not.toContain('secretHash');
    expect(list.body).not.toContain('secret_hash');
  });

  it('每个客户端 Key 的明文互不相同', async () => {
    const a = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/client-keys',
      headers: writeHeaders,
      payload: { name: 'a' },
    });
    const b = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/client-keys',
      headers: writeHeaders,
      payload: { name: 'b' },
    });
    expect(a.json().secret).not.toBe(b.json().secret);
  });

});

describe('D. 供应商类型', () => {
  it('上架 → 更新 → 内置类型不可删（409）', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/api/v1/admin/provider-types',
      headers: writeHeaders,
      payload: { typeKey: 'my_type', strategyType: 'rate_limit', builtIn: true },
    });
    expect(put.statusCode).toBe(201);

    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/admin/provider-types/my_type',
      headers: writeHeaders,
      payload: { strategyType: 'weighted' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().strategyType).toBe('weighted');

    // 内置类型：删除必须被拒，且原因是"不允许"而非"不存在"
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/admin/provider-types/my_type',
      headers: writeHeaders,
    });
    expect(del.statusCode).toBe(409);
  });

  it('删不存在的类型 → 404', async () => {
    const del = await app.inject({
      method: 'DELETE',
      url: '/api/v1/admin/provider-types/nope',
      headers: writeHeaders,
    });
    expect(del.statusCode).toBe(404);
  });
});

describe('E. DELETE 语义与空 body', () => {
  it('DELETE 带 application/json 但无 body → 正常走业务（不是 400）', async () => {
    const acc = await createSupplierViaHttp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/suppliers/${acc.accountPk}`,
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' },
      // 刻意不传 payload：这是最常见的删除调用形态
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().deleted).toBe(true);
  });

  it('DELETE 传了空对象 body 也可以（两种形态都通）', async () => {
    const acc = await createSupplierViaHttp();
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/suppliers/${acc.accountPk}`,
      headers: writeHeaders,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
  });

  it('POST 动作型端点（/disable）无 body → 正常生效', async () => {
    const acc = await createSupplierViaHttp();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/suppliers/${acc.accountPk}/disable`,
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('disabled');
  });

  it('POST 需要 body 的端点空 body 仍 400（由 zod 校验兜底，不是传输层）', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/suppliers',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' },
    });
    // 关键：拒绝原因必须是「字段缺失」，而不是「body 不能为空」
    // 后者会让人以为是传输层问题，实际是漏了 name
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('invalid request body');
    const fields = res.json().error.details.fields as Array<{ path: string }>;
    expect(fields.some((f) => f.path === 'name')).toBe(true);
  });

  it('非法 JSON body → 400 且错误信息明确', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/suppliers',
      headers: writeHeaders,
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('F. 无库时的诚实降级', () => {
  it('不传 database → 管理面返回 503 storage_unavailable（而不是 404 或 500）', async () => {
    const bare = await buildApp({ logger: false });
    try {
      const res = await bare.inject({
        method: 'GET',
        url: '/api/v1/admin/suppliers',
        headers: { host: '127.0.0.1:39000' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('storage_unavailable');
    } finally {
      await bare.close();
    }
  });

  it('无库时 /health 仍可用（部分能力与依赖可用性解耦）', async () => {
    const bare = await buildApp({ logger: false });
    try {
      const res = await bare.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
    } finally {
      await bare.close();
    }
  });
});
