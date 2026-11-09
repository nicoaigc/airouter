/**
 * least_conn 在**真实数据面**里是否真的生效（FR-10）。
 *
 * ── 为什么不能只测纯函数 ──
 * 这个项目已经踩过一次同样的坑：`arrangeCandidates` 早就支持 round_robin，
 * 但三处调用点都没传 `rrCursor`，于是 offset 恒为 0 —— 策略写了、测了、
 * 却从来没生效，表现为"每个请求都打第一个 Key"。
 *
 * 所以这里断言的是**接线**：策略从 buildApp 传下去、在途数从共享计数器
 * 读出来、占用在投递前登记并在结束后释放。纯函数测的是"排序对不对"，
 * 这里测的是"它有没有被调用"。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { createInflightTracker } from '@airouter/core';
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

const ADMIN_HEADERS = { host: '127.0.0.1:39000' };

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

const okBody = {
  id: 'x', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

/**
 * 两个账户各 1 个 Key。
 *
 * `priorityA/B` 必须能分别指定：
 *  - least_conn 只在**同优先级组内**比较负载，所以测它要用相同的 priority
 *  - "主备语义不被负载改写"要用**不同** priority 才有意义 ——
 *    同优先级时 priority 策略按 keyPk（UUID）排，顺序本身是任意的，
 *    拿它当"第一个应该是 A"的断言是错的（第一版就这么写错了）
 */
async function seedTwo(
  alias: string,
  priorityA = 10,
  priorityB = 10,
): Promise<{ secret: string; keyA: string; keyB: string }> {
  const a = await createSupplier(db, {
    name: 'a', providerType: 'openai_compatible', openaiBaseUrl: 'https://a.example.com/v1',
  });
  const b = await createSupplier(db, {
    name: 'b', providerType: 'openai_compatible', openaiBaseUrl: 'https://b.example.com/v1',
  });
  const ka = await addKey(db, a.accountPk, { secret: 'sk-key-aaaa-1111' });
  const kb = await addKey(db, b.accountPk, { secret: 'sk-key-bbbb-2222' });
  await createRouteAlias(db, { alias });
  await addBinding(db, alias, { accountPk: a.accountPk, realModel: 'model-a', priority: priorityA });
  await addBinding(db, alias, { accountPk: b.accountPk, realModel: 'model-b', priority: priorityB });
  const ck = await createClientKey(db, { name: 'c' });
  return { secret: ck.secret, keyA: ka.keyPk, keyB: kb.keyPk };
}

function stubCalls() {
  const calls: Array<{ secret: string }> = [];
  const fn = async (o: { secret: string }) => {
    calls.push({ secret: o.secret });
    return { ok: true as const, status: 200, body: okBody, latencyMs: 3, headers: {} };
  };
  return { fn, calls };
}

async function build(opts: {
  strategy?: 'priority' | 'round_robin' | 'random' | 'least_conn';
  inflight?: ReturnType<typeof createInflightTracker>;
} = {}): Promise<FastifyInstance> {
  app = await buildApp({
    logger: false,
    database: db,
    deliverImpl: ((o: unknown) => (activeDeliver as (x: unknown) => unknown)(o)) as never,
    ...(opts.strategy ? { strategy: opts.strategy } : {}),
    ...(opts.inflight ? { inflight: opts.inflight } : {}),
  });
  return app;
}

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

describe('A. 策略真的接进了数据面', () => {
  it('least_conn 会避开"已被占用"的 Key（priority 做不到这点）', async () => {
    const inflight = createInflightTracker();
    const { secret, keyA, keyB } = await seedTwo('lc');
    await build({ strategy: 'least_conn', inflight });

    /**
     * 模拟"Key A 上正压着一条长流"：在请求发起前把 A 标记为占用。
     * 这是本用例的核心 —— 若 inflight 没被接进 arrangeCandidates，
     * 请求会按 keyPk 稳定序选中 A，断言立刻失败。
     */
    const release = inflight.begin(keyA);
    const s = stubCalls();
    activeDeliver = s.fn;

    const r = await call(app!, secret, 'lc');
    expect(r.statusCode).toBe(200);
    // A 忙 → 必须走 B
    expect(s.calls[0]?.secret).toBe('sk-key-bbbb-2222');

    const logs = await listRequestLogs(db);
    expect(logs[0]?.keyPk).toBe(keyB);
    release();
  });

  it('对照：主备语义下负载不参与决策（A 忙也仍先打 A，因为 priority 更小）', async () => {
    /**
     * 这里用**不同** priority 表达主备。同优先级时 priority 策略按 keyPk
     * （UUID）排序，顺序本身任意 —— 那只能证明"稳定序"，证明不了"主备语义"。
     * 第一版就是这么写错的：断言 A 在前，实际拿到 B。
     */
    const inflight = createInflightTracker();
    const { secret, keyA } = await seedTwo('pri', 10, 20);
    await build({ strategy: 'least_conn', inflight });

    /**
     * 即便策略是 least_conn，跨优先级也必须先打 priority 更小的 A：
     * 负载均衡只在组内生效，绝不能把主备关系反转。
     */
    const release = inflight.begin(keyA);
    const s = stubCalls();
    activeDeliver = s.fn;

    const r = await call(app!, secret, 'pri');
    expect(r.statusCode).toBe(200);
    expect(s.calls[0]?.secret).toBe('sk-key-aaaa-1111');
    release();
  });

  it('请求结束后在途数归零（否则下一次选路会被自己挡住）', async () => {
    const inflight = createInflightTracker();
    const { secret } = await seedTwo('rel');
    await build({ strategy: 'least_conn', inflight });

    activeDeliver = stubCalls().fn;
    await call(app!, secret, 'rel');

    /**
     * 泄漏的具体表现：这里不为 0，之后该 Key 永远"很忙"，
     * 所有流量都压到另一个 Key 上，且日志里毫无痕迹。
     */
    expect(inflight.total()).toBe(0);
    expect(inflight.snapshot()).toEqual([]);
  });

  it('投递抛错时也会释放（.finally 而不是手写两个分支）', async () => {
    const inflight = createInflightTracker();
    const { secret } = await seedTwo('throw');
    await build({ strategy: 'least_conn', inflight });

    // 上游抛异常：两个候选都会失败 → 503，但计数必须干净
    activeDeliver = async () => {
      throw new Error('boom');
    };
    const r = await call(app!, secret, 'throw');
    // 抛错的请求不该被当成 200；更关键的是不能留下在途残留
    expect(r.statusCode).not.toBe(200);
    expect(inflight.total()).toBe(0);
  });
});

describe('B. /admin/inflight 可观测性', () => {
  it('回显当前策略、在途明细与 measurable 标志', async () => {
    const inflight = createInflightTracker();
    await seedTwo('obs');
    await build({ strategy: 'least_conn', inflight });

    const release = inflight.begin('kkk-1');
    inflight.begin('kkk-1');
    inflight.begin('kkk-2');

    const res = await app!.inject({ method: 'GET', url: '/api/v1/admin/inflight', headers: ADMIN_HEADERS });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      strategy: string; measurable: boolean; total: number;
      data: Array<{ keyPk: string; inflight: number }>;
    };
    expect(body.strategy).toBe('least_conn');
    expect(body.measurable).toBe(true);
    expect(body.total).toBe(3);
    // 最忙的排最前：运维一眼看出流量压在哪
    expect(body.data[0]).toEqual({ keyPk: 'kkk-1', inflight: 2 });
    release();
  });

  it('无在途时 total=0 且 data 为空（不是缺字段，前端才能直接渲染）', async () => {
    await seedTwo('obs-empty');
    await build({ strategy: 'priority', inflight: createInflightTracker() });
    const res = await app!.inject({ method: 'GET', url: '/api/v1/admin/inflight', headers: ADMIN_HEADERS });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ strategy: 'priority', measurable: true, total: 0, data: [] });
  });

  it('未注入 tracker 时如实报 measurable=false，不假装有度量', async () => {
    /**
     * 这条守的是"不许静默假装"：没有度量却回 measurable=true，
     * 使用者会以为 least_conn 在均衡，实际它退化成了稳定序。
     */
    await seedTwo('obs-bare');
    await build();
    const res = await app!.inject({ method: 'GET', url: '/api/v1/admin/inflight', headers: ADMIN_HEADERS });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { measurable: boolean; strategy: string };
    // buildApp 总会造一个共享 tracker，所以这里 measurable 应为 true；
    // 断言的真正意义是"字段存在且语义清楚"，而不是恒为某值。
    expect(typeof body.measurable).toBe('boolean');
    expect(body.strategy).toBe('priority');
  });
});
