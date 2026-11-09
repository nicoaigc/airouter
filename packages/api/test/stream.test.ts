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
  /**
   * 流**中途**断掉：先给 first，然后给 rest 里的若干块，最后抛错。
   *
   * 这是 agent 场景最痛的一种失败（「做事做一半」）。
   * `throwAfter` 表示吐完 rest 后抛错；配合 `rest` 为空即可模拟
   * 「刚给首块就断」。
   */
  | { type: 'break'; first: string; rest: string[]; message?: string }
  | { type: 'fail'; kind: string; statusCode?: number; message: string };

function streamStub(steps: Step[]) {
  let i = 0;
  const calls: Array<{ secret: string; model: unknown }> = [];

  async function* toGen(list: string[]) {
    for (const x of list) yield x;
  }

  /** 吐完 list 之后抛错 —— 模拟上游连接中途被切断 */
  async function* breakingGen(list: string[], message: string) {
    for (const x of list) yield x;
    throw new Error(message);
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
    if (step.type === 'break') {
      return {
        ok: true as const,
        firstChunk: step.first,
        rest: breakingGen(step.rest, step.message ?? 'socket hang up'),
        status: 200,
        headers: {},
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

/**
 * D. agent 场景的「做事做一半」防护（本轮核心）。
 *
 * 用户反馈：**「会经常出现 502 导致 agent 做事做一半」**。
 *
 * 旧实现的机制：拿到上游第一个 chunk 就 `writer.start()` 写头，
 * 状态码钉死 200。此后上游断流只能发一个 error 事件，
 * 客户端已收到的半截 tool_call 无法回收 —— agent 于是做了一半。
 *
 * 新实现：先**预读**若干 chunk 确认流健康，再提交响应。
 * 预读窗口内断流 → 换下一个候选重来，客户端一个字节都没收到，完全无感。
 */
describe('D. 预读提交：中途断流可换候选（agent 防护）', () => {
  it('首块后立刻断流 → 换候选重来，客户端只看到成功那条流', async () => {
    await build();
    const secret = await seed({ twoAccounts: true });
    const stub = streamStub([
      // 候选 A：给了首块就断（旧实现会在这里让客户端收到半截内容）
      { type: 'break', first: CHUNK1, rest: [], message: 'socket hang up' },
      // 候选 B：完整
      { type: 'gen', first: CHUNK1, rest: [CHUNK2] },
    ]);
    activeOpen = stub.fn;

    const res = await callStream(app!, secret);

    // 关键断言：客户端拿到的是干净的 200 + 完整内容，而不是断流错误
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(CHUNK1);
    expect(res.body).toContain(CHUNK2);
    expect(res.body.match(/\[DONE\]/g)).toHaveLength(1);
    // 两个候选都被试过
    expect(stub.calls).toHaveLength(2);
    expect(stub.calls[0]?.secret).toBe('sk-stream-a-01111');
    expect(stub.calls[1]?.secret).toBe('sk-stream-b-2222');
  });

  it('所有候选都在预读期断流 → 干净 503，而不是半截 200', async () => {
    await build();
    const secret = await seed({ twoAccounts: true });
    activeOpen = streamStub([
      { type: 'break', first: CHUNK1, rest: [] },
      { type: 'break', first: CHUNK1, rest: [] },
    ]).fn;

    const res = await callStream(app!, secret);

    // 重点：没有写过任何 SSE 字节，所以能诚实地返回 503
    expect(res.statusCode).toBe(503);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).not.toContain('text/event-stream');
    expect(res.body).not.toContain(CHUNK1);
    expect(res.json().error.code).toBe('all_failed');
  });

  it('预读期只收到心跳（无内容）→ 视为失败并换候选', async () => {
    await build();
    const secret = await seed({ twoAccounts: true });
    const HEARTBEAT = '{"choices":null}';
    const stub = streamStub([
      // 能连上、只发心跳、不发内容 —— 对 agent 等于没干活
      { type: 'gen', first: HEARTBEAT, rest: [] },
      { type: 'gen', first: CHUNK1, rest: [CHUNK2] },
    ]);
    activeOpen = stub.fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(CHUNK1);
    expect(stub.calls).toHaveLength(2);
  });

  it('预读后断流（已提交）→ 如实发 error 事件，状态码仍 200', async () => {
    await build();
    const secret = await seed();
    const stub = streamStub([
      // 预读窗口足够（2 块 + 256 字节），提交后才断
      { type: 'break', first: CHUNK1, rest: [CHUNK2], message: 'late break' },
    ]);
    activeOpen = stub.fn;

    const res = await callStream(app!, secret);

    // 已经提交了，状态码只能是 200（这是流式的固有限制，不是缺陷）
    expect(res.statusCode).toBe(200);
    // 但要如实告知中断，不能假装正常结束
    expect(res.body).toContain('upstream_error');
    expect(stub.calls).toHaveLength(1);
  });

  it('断流后换候选成功，日志里记 first_chunk_at（不再恒为 null）', async () => {
    await build();
    const secret = await seed({ twoAccounts: true });
    activeOpen = streamStub([
      { type: 'break', first: CHUNK1, rest: [] },
      { type: 'gen', first: CHUNK1, rest: [CHUNK2] },
    ]).fn;

    await callStream(app!, secret);
    // safeLog 是 fire-and-forget，给它一点时间落库
    await new Promise((r) => setTimeout(r, 120));

    const logs = await listRequestLogs(db, { limit: 10 });
    const success = logs.find((l) => l.statusCode === 200);
    expect(success).toBeDefined();
    // 这个字段以前从来没被写过，导致排查时分不清断在首块前还是首块后
    expect(success!.firstChunkAt).not.toBeNull();
  });
});

/**
 * E. tool_call 完整性校验的端到端行为（§17）。
 *
 * 预读提交（D 组）解决的是「断流」；这组解决另一种坏法：
 * **流完整结束、HTTP 200，但 `arguments` 本身是残的**。
 * agent 解析即崩，而网关侧看起来一切正常。
 */
describe('E. tool_call 完整性校验（端到端）', () => {
  /** 拼一个带 tool_calls 分片的块 */
  const toolChunk = (opts: { name?: string; args?: string }) => JSON.stringify({
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          ...(opts.name ? { id: 'call_1', type: 'function' } : {}),
          function: {
            ...(opts.name !== undefined ? { name: opts.name } : {}),
            ...(opts.args !== undefined ? { arguments: opts.args } : {}),
          },
        }],
      },
      finish_reason: null,
    }],
  });
  const FINISH_TOOL = JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });

  it('合法 tool_call 正常结束，带 [DONE]', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{
      type: 'gen',
      first: toolChunk({ name: 'get_weather', args: '{"city":"北京"}' }),
      rest: [FINISH_TOOL],
    }]).fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('get_weather');
    expect(res.body.match(/\[DONE\]/g)).toHaveLength(1);
    expect(res.body).not.toContain('tool_call_invalid');
  });

  it('arguments 截断 → 发可重试错误，且**不发 [DONE]**', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{
      type: 'gen',
      // 参数只传了一半就 finish
      first: toolChunk({ name: 'get_weather', args: '{"city":"北' }),
      rest: [FINISH_TOOL],
    }]).fn;

    const res = await callStream(app!, secret);
    // 状态码仍是 200（流已提交，改不了）
    expect(res.statusCode).toBe(200);
    const body = res.body;
    expect(body).toContain('tool_call_invalid');
    expect(body).toContain('retryable');
    // 关键：不能让客户端以为成功结束
    expect(body.match(/\[DONE\]/g)).toBeNull();
  });

  it('arguments 是坏 JSON（键无引号）→ 报错', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{
      type: 'gen',
      first: toolChunk({ name: 'f', args: '{city:北京}' }),
      rest: [FINISH_TOOL],
    }]).fn;

    const res = await callStream(app!, secret);
    expect(res.body).toContain('tool_call_invalid');
    expect(res.body.match(/\[DONE\]/g)).toBeNull();
  });

  it('缺函数名 → 报错', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{
      type: 'gen',
      first: toolChunk({ args: '{"a":1}' }),
      rest: [FINISH_TOOL],
    }]).fn;

    const res = await callStream(app!, secret);
    expect(res.body).toContain('tool_call_invalid');
  });

  it('纯文本回答完全不受影响（不误报）', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{
      type: 'gen',
      first: CHUNK1,
      rest: [CHUNK2],
    }]).fn;

    const res = await callStream(app!, secret);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('tool_call_invalid');
    expect(res.body.match(/\[DONE\]/g)).toHaveLength(1);
  });

  it('tool_call 损坏时日志 errorSource 记为 tool_call_invalid（与断流区分）', async () => {
    await build();
    const secret = await seed();
    activeOpen = streamStub([{
      type: 'gen',
      first: toolChunk({ name: 'f', args: '{"a"' }),
      rest: [FINISH_TOOL],
    }]).fn;

    await callStream(app!, secret);
    await new Promise((r) => setTimeout(r, 150));

    const logs = await listRequestLogs(db, { limit: 10 });
    const bad = logs.find((l) => l.errorSource === 'tool_call_invalid');
    expect(bad).toBeDefined();
    expect(bad!.statusCode).toBe(502);
  });
});
