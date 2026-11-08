/**
 * 限流的 HTTP 层集成（FR-13 验收条件）。
 *
 * 单测已经证明限流器算得对，这里要证明的是**它真的接在了请求链路上**。
 * 两件事完全不同：限流器写对了但忘了接线，症状是"配了策略请求照样通"，
 * 单测全绿也发现不了。
 *
 * 同时验证 PRD 的两条验收：
 *   - 第 N+1 次返回 429 且 error_source=rate_limit，并给出 Retry-After
 *   - 改阈值后不重启即生效
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { RateLimiter } from '@airouter/core';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  upsertRateLimitStrategy,
  listRequestLogs,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import {
  createClientKey,
  createSupplier,
  addKey,
  createRouteAlias,
  addBinding,
} from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance;
let limiter: RateLimiter;
/** 可控时钟：快进窗口而不真等 */
let clockMs = 1_700_000_000_000;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

afterAll(async () => {
  if (app) await app.close();
  await handle.close();
});

beforeEach(async () => {
  await truncateAllTables(db);
  clockMs = 1_700_000_000_000;
  limiter = new RateLimiter({ now: () => clockMs });
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined as unknown as FastifyInstance;
  }
});

/** 建 app。传 limiter 时用我们的可控时钟版本 */
async function freshApp(opts: { withLimiter?: boolean } = {}): Promise<FastifyInstance> {
  if (app) await app.close();
  app = await buildApp({
    logger: false,
    database: db,
    ...(opts.withLimiter !== false ? { limiter } : {}),
    deliverImpl: (async () => ({
      ok: true,
      body: {
        id: 'x', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      statusCode: 200,
      headers: {},
    })) as never,
  });
  return app;
}

async function seed(): Promise<string> {
  const acc = await createSupplier(db, {
    name: 'acc', providerType: 'openai_compatible', openaiBaseUrl: 'https://o.example.com/v1',
  });
  await addKey(db, acc.accountPk, { secret: 'sk-up-0001' });
  await createRouteAlias(db, { alias: 'claude-sonnet' });
  await addBinding(db, 'claude-sonnet', { accountPk: acc.accountPk, realModel: 'm' });
  const ck = await createClientKey(db, { name: 'c' });
  return ck.secret;
}

const call = (secret: string) => ({
  method: 'POST' as const,
  url: '/v1/chat/completions',
  headers: {
    host: '127.0.0.1:39000',
    'content-type': 'application/json',
    authorization: `Bearer ${secret}`,
  },
  payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
});

describe('A. 429 与 Retry-After（PRD 验收）', () => {
  it('第 N+1 次返回 429，带 Retry-After 与 error_source=rate_limit', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 2 }]);

    expect((await app.inject(call(secret))).statusCode).toBe(200);
    expect((await app.inject(call(secret))).statusCode).toBe(200);

    const denied = await app.inject(call(secret));
    expect(denied.statusCode).toBe(429);
    expect(denied.json().error.code).toBe('rate_limit');
    // Retry-After 必须存在且是正数
    const retry = Number(denied.headers['retry-after']);
    expect(Number.isFinite(retry)).toBe(true);
    expect(retry).toBeGreaterThan(0);

    // 日志里要记 rate_limit（PRD 明确要求 error_source=rate_limit）
    const logs = await listRequestLogs(db);
    const limited = logs.find((l) => l.statusCode === 429);
    expect(limited?.errorSource).toBe('rate_limit');
    expect(limited?.isSuccess).toBe(false);
  });

  it('放行时带头 X-RateLimit-Remaining，客户端可自行调节', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 5 }]);

    const res = await app.inject(call(secret));
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-ratelimit-remaining']).toBe('4');
    expect(res.headers['x-ratelimit-strategy']).toBe('fixed_window');
  });

  it('窗口过期后恢复放行', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 60, maxRequests: 1 }]);

    expect((await app.inject(call(secret))).statusCode).toBe(200);
    expect((await app.inject(call(secret))).statusCode).toBe(429);

    clockMs += 60_000;
    expect((await app.inject(call(secret))).statusCode).toBe(200);
  });
});

describe('B. 位置正确性（这组是设计约束，不只是行为）', () => {
  /**
   * 未授权请求不该消耗额度。
   *
   * 若限流放在 Key 校验之前，攻击者可以用无效 Key 把合法客户端的
   * 额度刷光 —— 一个"DoS 别人"的低成本手法。
   */
  it('无 Key 的请求返回 401，且不消耗额度', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 1 }]);

    // 先打 5 次无 Key 请求
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({
        method: 'POST', url: '/v1/chat/completions',
        headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
        payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'x' }] },
      });
      expect(res.statusCode).toBe(401);
    }

    // 合法客户端仍有完整额度
    expect((await app.inject(call(secret))).statusCode).toBe(200);
  });

  /**
   * 畸形请求也要被限流。
   *
   * 若限流放在 body 校验之后，一个发畸形请求的失控客户端
   * 每次都拿 400、永远不被计数，于是永远不会被拦住 ——
   * 它照样能把网关的 CPU 打满。
   */
  it('畸形 body 的请求也消耗额度（限流在 body 校验之前）', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 1 }]);

    const bad = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet' }, // 缺 messages
    });
    expect(bad.statusCode).toBe(400);

    // 额度已被这次畸形请求消耗
    expect((await app.inject(call(secret))).statusCode).toBe(429);
  });

  it('不同客户端 Key 各自独立计数', async () => {
    app = await freshApp();
    const secretA = await seed();
    const ckB = await createClientKey(db, { name: 'b' });
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 1 }]);

    expect((await app.inject(call(secretA))).statusCode).toBe(200);
    expect((await app.inject(call(secretA))).statusCode).toBe(429);
    // 另一个客户端不受影响
    expect((await app.inject(call(ckB.secret))).statusCode).toBe(200);
  });
});

describe('C. 热重建（PRD 验收：不重启生效）', () => {
  it('改阈值后立即生效', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 1 }]);

    expect((await app.inject(call(secret))).statusCode).toBe(200);
    expect((await app.inject(call(secret))).statusCode).toBe(429);

    // 直接改配置（等价于 reload）
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 100 }]);
    expect((await app.inject(call(secret))).statusCode).toBe(200);
  });

  it('通过 POST /rate-limit/reload 从数据库重载策略', async () => {
    app = await freshApp({ withLimiter: false });
    const secret = await seed();

    // 库里有策略，app 启动时会加载
    await upsertRateLimitStrategy(db, {
      typeKey: 'openai_compatible', strategyType: 'fixed_window',
      windowSeconds: 3600, maxRequests: 1,
    });

    // 重建 app 让它加载
    app = await freshApp({ withLimiter: false });

    expect((await app.inject(call(secret))).statusCode).toBe(200);
    expect((await app.inject(call(secret))).statusCode).toBe(429);

    // 改库 → reload → 新阈值生效
    await upsertRateLimitStrategy(db, {
      typeKey: 'openai_compatible', strategyType: 'fixed_window',
      windowSeconds: 3600, maxRequests: 50,
    });
    const reload = await app.inject({
      method: 'POST', url: '/api/v1/admin/rate-limit/reload',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' },
      payload: {},
    });
    expect(reload.statusCode).toBe(200);
    expect(reload.json().reloaded).toBe(1);

    expect((await app.inject(call(secret))).statusCode).toBe(200);
  });
});

describe('D. 管理面可见性', () => {
  it('GET /rate-limit 列出策略并给出人类可读窗口', async () => {
    await upsertRateLimitStrategy(db, {
      typeKey: 'openai_compatible', strategyType: 'fixed_window',
      windowSeconds: 18000, maxRequests: 1500,
    });
    app = await freshApp({ withLimiter: false });

    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/rate-limit',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.strategies).toHaveLength(1);
    expect(body.strategies[0]).toMatchObject({
      strategy: 'fixed_window',
      windowSeconds: 18000,
      maxRequests: 1500,
      // 18000 秒说成"5 小时"，省得使用者自己算
      windowHuman: '5 小时',
    });
  });

  /**
   * 坏配置必须**可见地跳过**，不能静默。
   *
   * "我明明配了 1500 次/5 小时却限不住" 的答案往往就在这里：
   * strategy_type 拼错、window_seconds 写成字符串、字段名写错。
   */
  it('非法配置列在 skipped 里而不是静默丢弃', async () => {
    await db.insert((await import('@airouter/storage')).providerTypes).values({
      typeKey: 'broken-type',
      strategyType: 'fixed_window',
      config: { window_seconds: 'oops', max_requests: 100 },
      builtIn: false,
    });
    app = await freshApp({ withLimiter: false });

    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/rate-limit',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().skipped).toHaveLength(1);
    expect(res.json().skipped[0].typeKey).toBe('broken-type');
  });

  it('无策略时接口返回空数组（不是错误）', async () => {
    app = await freshApp({ withLimiter: false });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/rate-limit',
      headers: { host: '127.0.0.1:39000', 'x-airouter-local': '1' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().strategies).toEqual([]);
    expect(res.json().skipped).toEqual([]);
  });

  it('限流状态端点受本机边界保护', async () => {
    app = await freshApp({ withLimiter: false });
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/rate-limit',
      headers: { host: 'evil.example' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('E. Anthropic 入口共用同一个限流器', () => {
  it('两个入口共用一个配额（不是各算一份）', async () => {
    app = await freshApp();
    const secret = await seed();
    limiter.load([{ strategy: 'fixed_window', windowSeconds: 3600, maxRequests: 2 }]);

    // 从 OpenAI 入口用掉 1 次
    expect((await app.inject(call(secret))).statusCode).toBe(200);

    // 从 Anthropic 入口用掉第 2 次
    const r2 = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', 'x-api-key': secret },
      payload: { model: 'claude-sonnet', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r2.statusCode).toBe(200);

    // 第 3 次从任一入口都该 429
    expect((await app.inject(call(secret))).statusCode).toBe(429);
  });
});
