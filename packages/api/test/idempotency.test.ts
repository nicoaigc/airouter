/**
 * 请求级幂等键（FR-22）。
 *
 * 三个必测的正确性约束：
 *   ① 同键重放 → 上游**只被调用一次**（PRD 核心验收）
 *   ② 缓存键必须含客户端 Key（否则跨客户端响应泄漏）
 *   ③ 同键不同 body → 报错而不是返回旧结果
 *
 * 以及一个设计边界的验证：**流式不参与幂等**。这不是偷懒，
 * 而是"先收完再缓存"会让流式失去全部意义。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { IdempotencyCache, fingerprintRequest } from '@airouter/core';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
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
let cache: IdempotencyCache;
let clockMs = 1_700_000_000_000;
/** 统计上游被调用了几次 —— 这是 PRD 验收的核心指标 */
let deliverCalls: unknown[] = [];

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
  deliverCalls = [];
  cache = new IdempotencyCache({ ttlSeconds: 300, maxEntries: 100, now: () => clockMs });
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined as unknown as FastifyInstance;
  }
});

let deliverResponse: unknown = null;

async function freshApp(): Promise<FastifyInstance> {
  if (app) await app.close();
  app = await buildApp({
    logger: false,
    database: db,
    idempotency: cache,
    deliverImpl: (async (o: unknown) => {
      deliverCalls.push(o);
      return deliverResponse;
    }) as never,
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

const okResponse = (marker: string) => ({
  ok: true,
  body: {
    id: marker, object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: marker }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  },
  statusCode: 200,
  headers: {},
});

const req = (secret: string, idemKey?: string, body?: unknown) => ({
  method: 'POST' as const,
  url: '/v1/chat/completions',
  headers: {
    host: '127.0.0.1:39000',
    'content-type': 'application/json',
    authorization: `Bearer ${secret}`,
    ...(idemKey ? { 'idempotency-key': idemKey } : {}),
  },
  payload: body ?? { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
});

describe('A. 核心验收：同键重放不重复转发', () => {
  it('第二次请求命中缓存，上游只被调用 1 次（PRD 原文验收）', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('first');

    const r1 = await app.inject(req(secret, 'key-1'));
    expect(r1.statusCode).toBe(200);
    expect(deliverCalls).toHaveLength(1);

    const r2 = await app.inject(req(secret, 'key-1'));
    expect(r2.statusCode).toBe(200);
    // 核心：上游仍然只被调用 1 次
    expect(deliverCalls).toHaveLength(1);

    // 响应内容与首次一致
    expect(r2.json().choices[0].message.content).toBe('first');
    // 重放要明确标记出来，否则调用方无法区分"真的重发了"还是"命中了缓存"
    expect(r2.headers['idempotency-replayed']).toBe('true');
  });

  it('重放时日志记 idempotency_key（便于对账）', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('x');

    await app.inject(req(secret, 'key-2'));
    await app.inject(req(secret, 'key-2'));

    const logs = await listRequestLogs(db);
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.idempotencyKey === 'key-2')).toBe(true);
  });

  it('不带 Idempotency-Key 时每次都真的转发', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('x');

    await app.inject(req(secret));
    await app.inject(req(secret));
    expect(deliverCalls).toHaveLength(2);
  });

  it('不同键各自独立转发', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('x');

    await app.inject(req(secret, 'a'));
    await app.inject(req(secret, 'b'));
    expect(deliverCalls).toHaveLength(2);

    // 各自重放都不再打上游
    await app.inject(req(secret, 'a'));
    await app.inject(req(secret, 'b'));
    expect(deliverCalls).toHaveLength(2);
  });
});

describe('B. 安全性：缓存键必须含客户端 Key', () => {
  /**
   * 只用 Idempotency-Key 做键的话，两个客户端用同样的键
   * （`"1"` 这种极常见）会互相拿到对方的响应 —— 跨用户响应泄漏。
   */
  it('两个客户端用同一个键不会互相命中', async () => {
    app = await freshApp();
    const secretA = await seed();
    const ckB = await createClientKey(db, { name: 'b' });
    deliverResponse = okResponse('x');

    await app.inject(req(secretA, 'same-key'));
    await app.inject(req(ckB.secret, 'same-key'));

    // 上游被调用了 2 次 —— 两个客户端各自真的发出去了
    expect(deliverCalls).toHaveLength(2);

    // 第二次不应该被标成 replayed（它是首次请求）
    const r = await app.inject(req(ckB.secret, 'same-key'));
    expect(r.headers['idempotency-replayed']).toBe('true');
    expect(deliverCalls).toHaveLength(2);
  });
});

describe('C. 用错键的处理', () => {
  it('同键不同 body → 422，不返回旧结果', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('x');

    await app.inject(req(secret, 'k', {
      model: 'claude-sonnet', messages: [{ role: 'user', content: 'first' }],
    }));

    const reused = await app.inject(req(secret, 'k', {
      model: 'claude-sonnet', messages: [{ role: 'user', content: 'different' }],
    }));

    expect(reused.statusCode).toBe(422);
    expect(reused.json().error.message).toContain('different request body');
    // 第二次不该打上游
    expect(deliverCalls).toHaveLength(1);
  });

  it('body 字段顺序不同但语义相同 → 视为同一请求（规范化）', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('x');

    await app.inject(req(secret, 'k', { model: 'claude-sonnet', temperature: 0.5, messages: [{ role: 'user', content: 'a' }] }));
    const second = await app.inject(req(secret, 'k', { messages: [{ role: 'user', content: 'a' }], temperature: 0.5, model: 'claude-sonnet' }));

    expect(second.statusCode).toBe(200);
    expect(second.headers['idempotency-replayed']).toBe('true');
    expect(deliverCalls).toHaveLength(1);
  });
});

describe('D. 失败不留缓存（允许同键重试）', () => {
  /**
   * 重放失败结果会把一次上游瞬时故障放大成永久故障 ——
   * 调用方多半是自动重试逻辑，不会换键。
   */
  it('首次失败后同键可以再试，且真的重新转发', async () => {
    app = await freshApp();
    const secret = await seed();

    deliverResponse = { ok: false, kind: 'http_5xx', statusCode: 500, message: 'boom', retried: false, latencyMs: 1 };
    const r1 = await app.inject(req(secret, 'retry-key'));
    expect(r1.statusCode).toBe(503);
    expect(deliverCalls).toHaveLength(1);

    // 上游恢复
    deliverResponse = okResponse('recovered');
    const r2 = await app.inject(req(secret, 'retry-key'));
    expect(r2.statusCode).toBe(200);
    expect(r2.json().choices[0].message.content).toBe('recovered');
    expect(deliverCalls).toHaveLength(2);
  });
});

describe('E. 并发与进行中', () => {
  it('同键并发请求：第二个拿到 409 而不是打到上游', async () => {
    app = await freshApp();
    const secret = await seed();

    /**
     * 让投递挂住，制造"第一个还在处理中"的窗口。
     * 这是幂等最重要的场景：客户端超时重发时，
     * 第二个请求不能也打到上游，否则就是双倍计费。
     */
    let release: (v: unknown) => void = () => {};
    const gate = new Promise((r) => { release = r; });
    deliverCalls = [];

    if (app) await app.close();
    app = await buildApp({
      logger: false,
      database: db,
      idempotency: cache,
      deliverImpl: (async (o: unknown) => {
        deliverCalls.push(o);
        await gate;
        return okResponse('x');
      }) as never,
    });

    const first = app.inject(req(secret, 'concurrent'));
    // 等第一个进入 in_flight
    await new Promise((r) => setTimeout(r, 80));

    const second = await app.inject(req(secret, 'concurrent'));
    expect(second.statusCode).toBe(409);
    expect(second.headers['retry-after']).toBeDefined();
    // 关键：第二个没有打到上游
    expect(deliverCalls).toHaveLength(1);

    release(null);
    const firstRes = await first;
    expect(firstRes.statusCode).toBe(200);
  });
});

describe('F. 流式不参与幂等', () => {
  /**
   * 流式响应要先收完才能缓存，而"收完再发"会让流式失去全部意义
   * （客户端要等全部生成完才看到第一个字）。
   *
   * 所以流式请求即使带 Idempotency-Key 也照常转发 ——
   * 这是显式取舍。关键在于**不能静默假装生效**：
   * 响应不带 Idempotency-Replayed 头，调用方能看出没生效。
   */
  it('流式请求带幂等键仍然每次都转发（不缓存）', async () => {
    if (app) await app.close();
    app = await buildApp({
      logger: false,
      database: db,
      idempotency: cache,
      openStreamImpl: (async () => ({
        ok: true,
        firstChunk: JSON.stringify({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] }),
        rest: (async function* () { /* 空 */ })(),
        statusCode: 200,
        headers: {},
      })) as never,
    });
    const secret = await seed();

    const streamReq = (k: string) => ({
      method: 'POST' as const,
      url: '/v1/chat/completions',
      headers: {
        host: '127.0.0.1:39000', 'content-type': 'application/json',
        authorization: `Bearer ${secret}`, 'idempotency-key': k,
      },
      payload: { model: 'claude-sonnet', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });

    const r1 = await app.inject(streamReq('stream-key'));
    expect(r1.statusCode).toBe(200);
    const r2 = await app.inject(streamReq('stream-key'));
    expect(r2.statusCode).toBe(200);
    // 两次都真的流式返回，且都不标 replayed
    expect(r1.headers['idempotency-replayed']).toBeUndefined();
    expect(r2.headers['idempotency-replayed']).toBeUndefined();
  });
});

describe('G. TTL 与容量', () => {
  it('TTL 过后同键重新转发', async () => {
    app = await freshApp();
    const secret = await seed();
    deliverResponse = okResponse('x');

    await app.inject(req(secret, 'ttl-key'));
    expect(deliverCalls).toHaveLength(1);

    clockMs += 301_000; // 超过 300 秒
    await app.inject(req(secret, 'ttl-key'));
    expect(deliverCalls).toHaveLength(2);
  });

  it('超容量时淘汰最老条目而不是拒绝新请求', async () => {
    const small = new IdempotencyCache({ ttlSeconds: 300, maxEntries: 2, now: () => clockMs });
    if (app) await app.close();
    app = await buildApp({
      logger: false, database: db, idempotency: small,
      deliverImpl: (async () => okResponse('x')) as never,
    });
    const secret = await seed();

    await app.inject(req(secret, 'k1'));
    await app.inject(req(secret, 'k2'));
    await app.inject(req(secret, 'k3'));

    // 缓存不超过上限，且新请求都成功（没有被拒绝）
    expect(small.size).toBeLessThanOrEqual(2);
  });
});

describe('H. 指纹函数', () => {
  it('相同语义的对象产生相同指纹（键顺序无关）', () => {
    expect(fingerprintRequest({ a: 1, b: 2 })).toBe(fingerprintRequest({ b: 2, a: 1 }));
  });

  it('不同的值产生不同指纹', () => {
    expect(fingerprintRequest({ a: 1 })).not.toBe(fingerprintRequest({ a: 2 }));
  });

  it('数组顺序有语义，不同顺序指纹不同', () => {
    expect(fingerprintRequest([1, 2])).not.toBe(fingerprintRequest([2, 1]));
  });

  it('嵌套对象也规范化', () => {
    expect(fingerprintRequest({ x: { a: 1, b: 2 } })).toBe(fingerprintRequest({ x: { b: 2, a: 1 } }));
  });

  it('指纹不包含原始内容（不能反推正文）', () => {
    const f = fingerprintRequest({ secret: 'my private prompt text' });
    expect(f).not.toContain('private');
    expect(f).not.toContain('prompt');
  });
});
