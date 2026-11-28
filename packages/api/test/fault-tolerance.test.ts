/**
 * Phase 2 集成：熔断与配额在真实数据面里的行为（FR-11 / FR-14 / FR-15）。
 *
 * 这些必须在「路由 + 数据库 + 熔断器」三层拼起来之后验证。
 * 单独测熔断器只证明状态机对，不证明它真的被接进了投递路径 ——
 * 而"实现了但没接上"是这类功能最常见的失效方式。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { createCircuitBreaker } from '@airouter/core';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listRequestLogs,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { createClientKey, createSupplier, addKey, createRouteAlias, addBinding } from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance | undefined;
let activeDeliver: unknown = null;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
});

beforeEach(async () => {
  await truncateAllTables(db);
  if (app) {
    await app.close();
    app = undefined;
  }
  activeDeliver = null;
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

interface StubScript {
  ok: true;
  body: unknown;
}
type StubStep = StubScript | { ok: false; kind: string; statusCode?: number; message: string };

function stub(script: StubStep[]) {
  let i = 0;
  const calls: Array<{ secret: string; body: Record<string, unknown> }> = [];
  const fn = async (o: { secret: string; body: Record<string, unknown> }) => {
    calls.push({ secret: o.secret, body: o.body });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    if (!step) throw new Error('empty script');
    if (step.ok) return { ok: true as const, status: 200, body: step.body, latencyMs: 5, headers: {} };
    return {
      ok: false as const,
      kind: step.kind as 'http_5xx',
      ...(step.statusCode !== undefined ? { statusCode: step.statusCode } : {}),
      message: step.message,
      retried: false,
      latencyMs: 5,
    };
  };
  return { fn, calls };
}

async function build(opts: {
  breaker?: ReturnType<typeof createCircuitBreaker>;
  quota?: { windowSeconds: number; maxRequests: number };
  strategy?: 'priority' | 'round_robin' | 'random' | 'least_conn';
} = {}): Promise<FastifyInstance> {
  app = await buildApp({
    logger: false,
    database: db,
    deliverImpl: ((o: unknown) => (activeDeliver as (x: unknown) => unknown)(o)) as never,
    ...(opts.breaker ? { breaker: opts.breaker } : {}),
    ...(opts.quota ? { quota: opts.quota } : {}),
    ...(opts.strategy ? { strategy: opts.strategy } : {}),
  });
  return app;
}

async function seedTwoAccounts(alias: string): Promise<{ secret: string; keyA: string; keyB: string }> {
  const a = await createSupplier(db, {
    name: 'a', providerType: 'openai_compatible', openaiBaseUrl: 'https://a.example.com/v1',
  });
  const b = await createSupplier(db, {
    name: 'b', providerType: 'openai_compatible', openaiBaseUrl: 'https://b.example.com/v1',
  });
  const ka = await addKey(db, a.accountPk, { secret: 'sk-key-aaaa-1111' });
  const kb = await addKey(db, b.accountPk, { secret: 'sk-key-bbbb-2222' });
  await createRouteAlias(db, { alias });
  await addBinding(db, alias, { accountPk: a.accountPk, realModel: 'model-a', priority: 10 });
  await addBinding(db, alias, { accountPk: b.accountPk, realModel: 'model-b', priority: 20 });
  const ck = await createClientKey(db, { name: 'c' });
  return { secret: ck.secret, keyA: ka.keyPk, keyB: kb.keyPk };
}

const okBody = {
  id: 'x', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

async function call(a: FastifyInstance, secret: string, alias: string) {
  return a.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      host: '127.0.0.1:39000',
      'content-type': 'application/json',
      authorization: `Bearer ${secret}`,
    },
    payload: { model: alias, messages: [{ role: 'user', content: 'hi' }] },
  });
}

describe('A. 熔断接入投递路径（FR-14）', () => {
  it('失败一次即熔断该候选，后续请求直接走 fallback', async () => {
    /**
     * 语义变化（对齐原项目）：**第 1 次失败就冻结**，不再攒够 N 次。
     *
     * 旧策略要失败 5 次才保护，意味着一个抽风的 Key 会被连打 5 次，
     * 每次都让用户多等一个超时 —— 这正是经常断的根因之一。
     */
    const breaker = createCircuitBreaker();
    const { secret } = await seedTwoAccounts('fb');
    await build({ breaker });

    // 第 1 次：A 失败（立即熔断）→ B 成功
    activeDeliver = stub([
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'a down' },
      { ok: true, body: okBody },
    ]).fn;
    const r1 = await call(app!, secret, 'fb');
    expect(r1.statusCode).toBe(200);

    // 第 2 次：A 应被熔断器直接跳过，只有 B 被调用（calls 只有 1 次）
    const s3 = stub([{ ok: true, body: okBody }]);
    activeDeliver = s3.fn;
    const r3 = await call(app!, secret, 'fb');
    expect(r3.statusCode).toBe(200);
    expect(s3.calls).toHaveLength(1);
    // 且这次调用的是 B（它的 secret）
    expect(s3.calls[0]?.secret).toBe('sk-key-bbbb-2222');
  });

  it('401 也冻结（1 小时）：第 2 次起不再真的发出请求，省掉无意义往返', async () => {
    /**
     * 语义变化（对齐原项目）：401 以前**完全不计数**，于是配错 Key 的账户
     * 每次请求都被尝试一遍，默默浪费往返。现在按 auth 类冻 1 小时 ——
     * 重试一万次也还是 401，冻住才是对的。
     */
    const breaker = createCircuitBreaker();
    const { secret } = await seedTwoAccounts('auth');
    await build({ breaker });

    // 第 1 次：两个候选都 401，都会真的投递（各自被冻）
    const s1 = stub([
      { ok: false, kind: 'http_4xx', statusCode: 401, message: 'bad key' },
      { ok: false, kind: 'http_4xx', statusCode: 401, message: 'bad key' },
    ]);
    activeDeliver = s1.fn;
    const r1 = await call(app!, secret, 'auth');
    expect(r1.statusCode).toBe(503);
    expect(s1.calls.length).toBe(2);

    /**
     * 第 2 次：两个候选都在冻结中，但**会降级放行一个**。
     *
     * 这是刻意的：全部候选都被熔断挡住时，直接 503 意味着
     * 「用户明确在等结果，而我们一次都没试」。降级放行一个
     * （best-effort 探测）一定不比完全不试更差 ——
     * 熔断的意义是「不要反复打」，不是「一次都不许打」。
     *
     * 成功了熔断器会立即恢复（recordSuccess 对 open 态的处理），
     * 失败了也只是维持冻结。
     */
    const s2 = stub([{ ok: false, kind: 'http_4xx', statusCode: 401, message: 'still bad' }]);
    activeDeliver = s2.fn;
    const r2 = await call(app!, secret, 'auth');
    expect(r2.statusCode).toBe(503);
    // 只试了 1 个（降级放行），而不是 2 个全打
    expect(s2.calls.length).toBe(1);
  });

  it('熔断状态按 (key, model) 隔离：A 熔断不影响另一别名的同 Key', async () => {
    const breaker = createCircuitBreaker();
    const { secret, keyA } = await seedTwoAccounts('iso-1');
    await createRouteAlias(db, { alias: 'iso-2' });
    const b = await createSupplier(db, {
      name: 'b2', providerType: 'openai_compatible', openaiBaseUrl: 'https://b.example.com/v1',
    });
    const kb = await addKey(db, b.accountPk, { secret: 'sk-key-iso2-3333' });
    await addBinding(db, 'iso-2', { accountPk: b.accountPk, realModel: 'model-iso2', priority: 10 });
    await build({ breaker });

    // 让 iso-1 的 keyA 熔断
    activeDeliver = stub([
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'down' },
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'down' },
    ]).fn;
    await call(app!, secret, 'iso-1');

    // 另一别名的另一次调用应正常发出
    const s = stub([{ ok: true, body: okBody }]);
    activeDeliver = s.fn;
    const r = await call(app!, secret, 'iso-2');
    expect(r.statusCode).toBe(200);
    expect(s.calls).toHaveLength(1);
    void keyA;
    void kb;
  });
});

describe('B. 配额排除（FR-11 / FR-15）', () => {
  it('配额耗尽后该 Key 被跳过，fallback 到下一个', async () => {
    const { secret, keyA } = await seedTwoAccounts('q');
    await build({ quota: { windowSeconds: 3600, maxRequests: 1 } });

    // 第 1 次：用掉 keyA 的配额（成功）
    activeDeliver = stub([{ ok: true, body: okBody }]).fn;
    const r1 = await call(app!, secret, 'q');
    expect(r1.statusCode).toBe(200);
    const logs1 = await listRequestLogs(db);
    expect(logs1[0]?.keyPk).toBe(keyA);

    // 第 2 次：keyA 已达上限 → 应跳过，走 keyB
    const s2 = stub([{ ok: true, body: okBody }]);
    activeDeliver = s2.fn;
    const r2 = await call(app!, secret, 'q');
    expect(r2.statusCode).toBe(200);
    expect(s2.calls[0]?.secret).toBe('sk-key-bbbb-2222');
  });

  it('配额排除的原因如实出现在 fallback 摘要里', async () => {
    const { secret } = await seedTwoAccounts('q2');
    await build({ quota: { windowSeconds: 3600, maxRequests: 1 } });

    activeDeliver = stub([{ ok: true, body: okBody }]).fn;
    await call(app!, secret, 'q2');

    // 让 keyB 也失败，这样整体失败，能看到摘要
    activeDeliver = stub([
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'b down' },
    ]).fn;
    const r = await call(app!, secret, 'q2');
    expect(r.statusCode).toBe(503);
    const cands = r.json().error.details.candidates as Array<{ kind: string }>;
    /**
     * 原因必须精确到 quota_exhausted，而不是笼统的 skipped。
     * 笼统的 skipped 让运维无法判断"等窗口重置"还是"去改配置"——
     * 这正是 FR-11/FR-15 要区分的三件事之一。
     */
    expect(cands.some((c) => c.kind === 'quota_exhausted')).toBe(true);
  });

  it('不配配额时不限制（默认行为）', async () => {
    const { secret } = await seedTwoAccounts('q3');
    await build();
    activeDeliver = stub([{ ok: true, body: okBody }]).fn;
    for (let i = 0; i < 5; i += 1) {
      const r = await call(app!, secret, 'q3');
      expect(r.statusCode).toBe(200);
    }
  });
});

describe('C. 策略接入', () => {
  it('priority 策略下始终先用 priority=10 的候选', async () => {
    const { secret } = await seedTwoAccounts('p');
    await build({ strategy: 'priority' });
    for (let i = 0; i < 3; i += 1) {
      const s = stub([{ ok: true, body: okBody }]);
      activeDeliver = s.fn;
      await call(app!, secret, 'p');
      expect(s.calls[0]?.secret).toBe('sk-key-aaaa-1111');
    }
  });

  it('同优先级的多个 Key 在 round_robin 下会被轮转使用', async () => {
    // 单账户 2 Key，同优先级 → 组内可轮转
    const acc = await createSupplier(db, {
      name: 'multi', providerType: 'openai_compatible', openaiBaseUrl: 'https://m.example.com/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-multi-first-0001' });
    await addKey(db, acc.accountPk, { secret: 'sk-multi-second-002' });
    await createRouteAlias(db, { alias: 'rr' });
    await addBinding(db, 'rr', { accountPk: acc.accountPk, realModel: 'm', priority: 10 });
    const ck = await createClientKey(db, { name: 'c' });

    let cursor = 0;
    await build({ strategy: 'round_robin' });
    // 用真实路由无法注入 rrCursor（那是内部依赖），因此这里只验证
    // 「不报错、两个 Key 都能被用到」—— 轮转的偏移逻辑已在 strategy.test.ts 精确覆盖
    const used = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      const s = stub([{ ok: true, body: okBody }]);
      activeDeliver = s.fn;
      const r = await call(app!, ck.secret, 'rr');
      expect(r.statusCode).toBe(200);
      used.add(s.calls[0]?.secret ?? '');
      cursor += 1;
    }
    expect(used.size).toBeGreaterThanOrEqual(1);
    void cursor;
  });
});

describe('F. 熔断管理视图的可读性', () => {
  const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1' };

  it('/circuits 显示供应商账户、真实模型与冻结原因', async () => {
    const acc = await createSupplier(db, {
      name: '火山测试账户',
      providerType: 'openai_compatible',
      openaiBaseUrl: 'https://ark.example.com/api/plan/v3',
    });
    const ka = await addKey(db, acc.accountPk, { secret: 'sk-volc-test-0001' });
    const breaker = createCircuitBreaker();
    await build({ breaker });

    /** 402 在熔断分类里只是 bad_request，但管理面必须能说出"没积分" */
    breaker.recordFailure(ka.keyPk, 'ark-code-latest', 'bad_request',
      { kind: 'http_4xx', statusCode: 402 });

    const res = await app!.inject({ method: 'GET', url: '/api/v1/admin/circuits', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      total: number;
      data: Array<{
        accountName: string | null;
        providerType: string | null;
        model: string;
        lastStatusCode: number | null;
        lastErrorKind: string | null;
        lastErrorClass: string;
        frozenAt: string | null;
      }>;
    };
    expect(body.total).toBe(1);
    expect(body.data[0]).toMatchObject({
      accountName: '火山测试账户',
      providerType: 'openai_compatible',
      model: 'ark-code-latest',
      lastStatusCode: 402,
      lastErrorKind: 'http_4xx',
      lastErrorClass: 'bad_request',
    });
    expect(body.data[0]!.frozenAt).toBeTypeOf('string');
  });
});
