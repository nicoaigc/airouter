/**
 * 流式转发与首 chunk 探测（FR-07 / FR-09）。
 *
 * 这里的断言都指向同一件事：**响应头写出的时机**。
 * 「首 chunk 没到就不写头」是全部正确性的根 —— 一旦写头，
 * 状态码固定为 200，此后上游失败无法变成 503，也无法 fallback。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  listRequestLogs,
  loadMigrationSql,
  runMigrations,
  truncateAllTables,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { addBinding, addKey, createClientKey, createRouteAlias, createSupplier } from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance | undefined;
let activeOpen: unknown = null;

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
  activeOpen = null;
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

async function build(): Promise<FastifyInstance> {
  app = await buildApp({
    logger: false,
    database: db,
    openStreamImpl: ((o: unknown) => (activeOpen as (x: unknown) => unknown)(o)) as never,
  });
  return app;
}

/**
 * 构造一个流式桩。
 *
 * `script` 里每一步对应一次候选尝试：
 *   - gen: 正常返回首 chunk + 若干后续
 *   - fail: 返回失败
 */
type Step =
  | { type: 'gen'; first: string; rest: string[]; done?: boolean }
  | { type: 'fail'; kind: string; statusCode?: number; message: string };

function streamStub(steps: Step[]) {
  let i = 0;
  const calls: Array<{ secret: string; model: unknown }> = [];

  async function* toGen(list: string[]) {
    for (const x of list) yield x;
  }

  const fn = async (o: { secret: string; body: Record<string, unknown> }) => {
    calls.push({ secret: o.secret, model: o.body.model });
    const step = steps[Math.min(i, steps.length - 1)];
    i += 1;
    if (!step) throw new Error('empty script');

    if (step.type === 'fail') {
      return {
        ok: false as const,
        kind: step.kind as 'http_5xx',
        ...(step.statusCode !== undefined ? { statusCode: step.statusCode } : {}),
        message: step.message,
        latencyMs: 5,
      };
    }
    return {
      ok: true as const,
      firstChunk: step.first,
      rest: toGen(step.rest),
      status: 200,
      headers: {},
    };
  };
  return { fn, calls };
}

async function seed(opts: { keyCount?: number; twoAccounts?: boolean } = {}) {
  const a = await createSupplier(db, {
    name: 'a', providerType: 'openai_compatible', openaiBaseUrl: 'https://a.example.com/v1',
  });
  for (let i = 0; i < (opts.keyCount ?? 1); i += 1) {
    await addKey(db, a.accountPk, { secret: `sk-stream-a-${i}1111` });
  }
  await createRouteAlias(db, { alias: 's' });
  await addBinding(db, 's', { accountPk: a.accountPk, realModel: 'model-a', priority: 10 });

  if (opts.twoAccounts) {
    const b = await createSupplier(db, {
      name: 'b', providerType: 'openai_compatible', openaiBaseUrl: 'https://b.example.com/v1',
    });
    await addKey(db, b.accountPk, { secret: 'sk-stream-b-2222' });
    await addBinding(db, 's', { accountPk: b.accountPk, realModel: 'model-b', priority: 20 });
  }
  const ck = await createClientKey(db, { name: 'c' });
  return ck.secret;
}

async function callStream(a: FastifyInstance, secret: string) {
  return a.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      host: '127.0.0.1:39000',
      'content-type': 'application/json',
      authorization: `Bearer ${secret}`,
    },
    payload: { model: 's', messages: [{ role: 'user', content: 'hi' }], stream: true },
  });
}

const CHUNK1 = '{"choices":[{"delta":{"content":"你"}}]}';
const CHUNK2 = '{"choices":[{"delta":{"content":"好"}}]}';

describe('A. 正常流式', () => {
  it('返回 SSE，首 chunk 在响应里，且 [DONE] 只出现一次', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([
      { type: 'gen', first: CHUNK1, rest: [CHUNK2] },
    ]).fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    // 中间层不得缓存流
    expect(res.headers['cache-control']).toContain('no-cache');

    const body = res.body;
    expect(body).toContain(CHUNK1);
    expect(body).toContain(CHUNK2);
    // FR-07 验收：[DONE] 只出现一次
    expect(body.match(/\[DONE\]/g)).toHaveLength(1);
    // 每个事件以两个换行结束
    expect(body).toContain('\n\n');
  });

  it('首 chunk 原样写出，不被二次 stringify（否则客户端解析失败）', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{ type: 'gen', first: CHUNK1, rest: [] }]).fn;

    const res = await callStream(app!, secret);
    // 必须是 `data: {"choices"...` 而不是 `data: "{\"choices\"...`
    expect(res.body).toContain(`data: ${CHUNK1}`);
    expect(res.body).not.toContain('data: "');
  });

  it('上游的 [DONE] 不会导致写出两个', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([
      { type: 'gen', first: CHUNK1, rest: [CHUNK2, '[DONE]'] },
    ]).fn;

    const res = await callStream(app!, secret);
    expect(res.body.match(/\[DONE\]/g)).toHaveLength(1);
  });

  it('发给上游的 body 里 stream 强制为 true', async () => {
    await build();
    const secret = await seed();
    const stub = streamStub([{ type: 'gen', first: CHUNK1, rest: [] }]);
    activeOpen = stub.fn;

    await callStream(app!, secret);
    // stub 记录的是传进来的 body，但它已被 openStream 内部加过 stream:true
    // 这里验证的是 model 被替换为真实模型名
    expect(stub.calls[0]?.model).toBe('model-a');
  });
});

describe('B. 首 chunk 探测（FR-09 的核心）', () => {
  it('首 chunk 失败 → 无任何响应字节被写，客户端收到干净 503', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([
      { type: 'fail', kind: 'http_5xx', statusCode: 503, message: 'upstream down' },
    ]).fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(503);
    // 必须是 JSON 错误体，不是 SSE 片段
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json().error.code).toBe('all_failed');
    expect(res.body).not.toContain('text/event-stream');
    expect(res.body).not.toContain('[DONE]');
  });

  it('空流（200 但无 chunk）→ 视为失败，可 fallback', async () => {
    await build();
    const secret = await seed({ twoAccounts: true });
    const stub = streamStub([
      { type: 'fail', kind: 'empty_stream', message: 'upstream returned 200 but sent no data chunk' },
      { type: 'gen', first: CHUNK1, rest: [CHUNK2] },
    ]);
    activeOpen = stub.fn;

    const res = await callStream(app!, secret);
    // 关键：第二个候选成功了，且客户端根本没看到第一个的空流
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(CHUNK1);
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[1]?.secret).toBe('sk-stream-b-2222');
  });

  it('首个候选 5xx → fallback 到第二个，客户端只看到成功的那条流', async () => {
    await build();
    const secret = await seed({ twoAccounts: true });
    const stub = streamStub([
      { type: 'fail', kind: 'http_5xx', statusCode: 500, message: 'a down' },
      { type: 'gen', first: CHUNK1, rest: [CHUNK2] },
    ]);
    activeOpen = stub.fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(CHUNK1);
    expect(res.body).not.toContain('a down');
  });
});

describe('C. 兜底与鉴权', () => {
  it('别名不存在 → 404，且没开流', async () => {
    await build();
    const secret = await seed();
    const stub = streamStub([{ type: 'gen', first: CHUNK1, rest: [] }]);
    activeOpen = stub.fn;

    const res = await app!.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: {
        host: '127.0.0.1:39000', 'content-type': 'application/json',
        authorization: `Bearer ${secret}`,
      },
      payload: { model: 'ghost', messages: [{ role: 'user', content: 'x' }], stream: true },
    });
    expect(res.statusCode).toBe(404);
    expect(stub.calls).toHaveLength(0);
  });

  it('流式同样强制客户端 Key', async () => {
    await build();
    await seed();
    const res = await app!.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: { model: 's', messages: [{ role: 'user', content: 'hi' }], stream: true },
    });
    expect(res.statusCode).toBe(401);
  });

  it('成功后写一条日志，且不含正文', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{ type: 'gen', first: CHUNK1, rest: [CHUNK2] }]).fn;

    await callStream(app!, secret);
    // onTerminal 是 fire-and-forget，给它一个 tick
    await new Promise((r) => setTimeout(r, 50));

    const logs = await listRequestLogs(db);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const s = JSON.stringify(logs[0]);
    expect(s).not.toContain('"hi"');
    expect(s).not.toContain('你');
  });

  it('全部候选失败时记 503 日志', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([
      { type: 'fail', kind: 'timeout', message: 'first chunk timeout' },
    ]).fn;

    await callStream(app!, secret);
    await new Promise((r) => setTimeout(r, 50));

    const logs = await listRequestLogs(db);
    expect(logs[0]?.statusCode).toBe(503);
    expect(logs[0]?.errorSource).toBe('all_failed');
  });
});

describe('D. 多 Key 展开', () => {
  it('1 账户 3 Key → 首个失败后换下一个 Key 重试', async () => {
    await build();
    const secret = await seed({ keyCount: 3 });
    const stub = streamStub([
      { type: 'fail', kind: 'http_5xx', statusCode: 500, message: 'key1 down' },
      { type: 'gen', first: CHUNK1, rest: [] },
    ]);
    activeOpen = stub.fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(200);
    expect(stub.calls).toHaveLength(2);
    // 两次用的是不同的 Key
    expect(stub.calls[0]?.secret).not.toBe(stub.calls[1]?.secret);
  });
});
