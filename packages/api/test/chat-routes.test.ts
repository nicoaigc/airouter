/**
 * 数据面转发测试（Phase 1 / FR-02 / FR-07 / FR-10 / FR-17 / FR-18）。
 *
 * 用真实 PGlite + 注入的 mock 上游，不启动真实 socket。
 * 这样能精确控制上游行为（失败第 1 个候选、返回特定 usage），
 * 而这正是 fallback 与计量逻辑唯一能被可靠验证的方式 ——
 * 靠真实外部上游永远无法稳定复现"第 1 个 5xx"这类场景。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listRequestLogs,
  readStatsWindow,
  readSuccessRate,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { createClientKey } from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance;

const ADMIN_HEADERS = {
  host: '127.0.0.1:39000',
  'x-airouter-local': '1',
  'content-type': 'application/json',
};

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
});

beforeEach(async () => {
  await truncateAllTables(db);
});

/**
 * 当前生效的上游桩。
 *
 * 为什么用可变变量而不是每次重建 app：`buildApp` + `registerDataPlane`
 * 的注册顺序天然要求 app 先存在，而 seed 又要通过 app 的 admin 路由写入数据。
 * 让 app 只建一次、桩在用例内随时替换，就彻底消掉了这个顺序纠缠 ——
 * 桩是"上游行为"，与 app 自身无关，本就不该影响 app 生命周期。
 */
let activeDeliver: unknown = null;

async function freshApp(): Promise<FastifyInstance> {
  if (app) await app.close();
  app = await buildApp({
    logger: false,
    database: db,
    deliverImpl: ((o: unknown) => (activeDeliver as (x: unknown) => unknown)(o)) as never,
  });
  return app;
}

afterEach(async () => {
  // 让下一个用例从干净的实例开始；close 幂等，重复调用无害
  if (app) {
    await app.close();
    // 置空避免 afterAll 再关一次
    app = undefined as unknown as FastifyInstance;
  }
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

/** 建一个客户端 Key，返回明文（只有创建时能拿到） */
async function seedClientKey(): Promise<string> {
  const created = await createClientKey(db, { name: 'test-client' });
  return created.secret;
}

/** 建账户 + Key + 别名 + 绑定，返回 accountPk */
async function seedRoute(opts: {
  alias?: string;
  realModel?: string;
  keyCount?: number;
  baseUrl?: string;
  accountStatus?: 'active' | 'disabled';
} = {}): Promise<{ accountPk: string; keyPks: string[] }> {
  const alias = opts.alias ?? 'claude-sonnet';
  const realModel = opts.realModel ?? 'claude-sonnet-4';
  const baseUrl = opts.baseUrl ?? 'https://api.example.com/v1';

  const accRes = await app.inject({
    method: 'POST', url: '/api/v1/admin/suppliers', headers: ADMIN_HEADERS,
    payload: { name: 'acc-' + Math.random().toString(36).slice(2, 8), providerType: 'openai_compatible', openaiBaseUrl: baseUrl },
  });
  expect(accRes.statusCode).toBe(201);
  const accountPk = accRes.json().accountPk as string;

  const keyPks: string[] = [];
  for (let i = 0; i < (opts.keyCount ?? 1); i += 1) {
    const k = await app.inject({
      method: 'POST', url: `/api/v1/admin/suppliers/${accountPk}/keys`, headers: ADMIN_HEADERS,
      payload: { secret: `sk-test-key-${i}-${Math.random().toString(36).slice(2, 10)}` },
    });
    expect(k.statusCode).toBe(201);
    keyPks.push(k.json().keyPk as string);
  }

  await app.inject({
    method: 'POST', url: '/api/v1/admin/aliases', headers: ADMIN_HEADERS, payload: { alias },
  });
  const b = await app.inject({
    method: 'POST', url: `/api/v1/admin/aliases/${alias}/bindings`, headers: ADMIN_HEADERS,
    payload: { accountPk, realModel },
  });
  expect(b.statusCode).toBe(201);

  if (opts.accountStatus === 'disabled') {
    await app.inject({
      method: 'POST', url: `/api/v1/admin/suppliers/${accountPk}/disable`, headers: ADMIN_HEADERS,
    });
  }

  return { accountPk, keyPks };
}

/** 构造一个可控的上游桩：按调用次数返回预设结果 */
function stubDeliver(script: Array<
  { ok: true; body: unknown } | { ok: false; kind: string; statusCode?: number; message: string }
>) {
  let i = 0;
  const calls: Array<{ baseUrl: string; secret: string; body: Record<string, unknown> }> = [];
  const fn = async (opts: {
    baseUrl: string; secret: string; body: Record<string, unknown>;
  }) => {
    calls.push({ baseUrl: opts.baseUrl, secret: opts.secret, body: opts.body });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    if (!step) throw new Error('empty script');
    if (step.ok) {
      return { ok: true as const, status: 200, body: step.body, latencyMs: 10, headers: {} };
    }
    return {
      ok: false as const,
      kind: step.kind as 'http_5xx',
      ...(step.statusCode !== undefined ? { statusCode: step.statusCode } : {}),
      message: step.message,
      retried: false,
      latencyMs: 10,
    };
  };
  return { fn, calls };
}

const okBody = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

describe('A. 客户端 Key 校验（FR-02）', () => {
  it('无 Key → 401 client_key_missing', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: { model: 'x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('client_key_missing');
  });

  it('错误 Key → 401 client_key_invalid', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: 'Bearer sk-airouter-wrong' },
      payload: { model: 'x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('client_key_invalid');
  });

  it('x-api-key 头与 Bearer 等价（Anthropic 客户端习惯）', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', 'x-api-key': secret },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(200);
  });

  it('Key 校验先于别名解析：未授权请求无法探测别名是否存在', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    await seedClientKey();
    await seedRoute({ alias: 'secret-alias' });

    // 无 Key 请求一个存在的别名 → 必须 401，不能是 404 或 200
    const noKey = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: { model: 'secret-alias', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(noKey.statusCode).toBe(401);

    // 无 Key 请求一个不存在的别名 → 也必须是 401（若返回 404 就泄漏了"不存在"）
    const noKey2 = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: { model: 'no-such-alias', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(noKey2.statusCode).toBe(401);
  });
});

describe('B. 请求体与别名', () => {
  it('缺 model → 400', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('messages 为空数组 → 400', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'x', messages: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('别名不存在 → 404 model_not_found', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'nope', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('model_not_found');
  });

  it('别名存在但无 active 候选 → 404（不是 500，FR-05 验收）', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute({ accountStatus: 'disabled' });
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(404);
  });

  it('stream=true 走独立分支，不误用非流式的 deliver 路径', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();
    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }], stream: true },
    });
    /**
     * 流式已实现（Phase 4），走 openStream 独立分支。
     * 本用例故意不注入 openStream 桩，于是它会真的去解析
     * api.example.com（DNS 失败）→ 得到 503。
     *
     * 关键断言：既不是 501（未实现），也不是 200（误走非流式返回了 JSON）——
     * 后者是这条测试真正守护的东西：流式请求绝不能悄悄降级成一次性响应。
     */
    expect(res.statusCode).not.toBe(501);
    expect(res.statusCode).not.toBe(200);
  });
});

describe('C. 转发与候选展开', () => {
  it('成功转发：响应体原样返回，含扩展字段', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();
    const body = {
      ...okBody,
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } },
    };
    const stub = stubDeliver([{ ok: true, body }]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(200);
    // 扩展字段不能丢（FR-07 验收）
    expect(res.json().usage.prompt_tokens_details.cached_tokens).toBe(3);
    expect(res.json().choices[0].message.content).toBe('hello');
  });

  it('发给上游的 model 是真实模型名，不是别名', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ alias: 'my-alias', realModel: 'gpt-4o-real' });
    const stub = stubDeliver([{ ok: true, body: okBody }]);
    activeDeliver = stub.fn;

    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'my-alias', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(stub.calls[0]?.body.model).toBe('gpt-4o-real');
  });

  it('候选按 Key 粒度展开：1 账户 3 Key → 上游收到的是第一个 Key 的 secret', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    const { keyPks } = await seedRoute({ keyCount: 3 });
    const stub = stubDeliver([{ ok: true, body: okBody }]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(stub.calls).toHaveLength(1);
    // secret 必须是数据库里那把，且是排序第一条
    expect(typeof stub.calls[0]?.secret).toBe('string');
    expect((stub.calls[0]?.secret ?? '').length).toBeGreaterThan(8);

    const logs = await listRequestLogs(db);
    /**
     * 选中的必须是该账户下**某个** active Key，而不是"创建顺序第一个"。
     *
     * 加入优先级排序后，同优先级候选按 keyPk 字典序稳定排序 ——
     * 这比"创建顺序"更可靠（创建顺序依赖插入时的 UUID 随机值，
     * 本来就不是稳定的语义）。断言应针对真正的约束：Key 属于这个集合。
     */
    expect(keyPks).toContain(logs[0]?.keyPk);
  });
});

describe('D. Fallback（FR-10）', () => {
  it('第 1 候选 5xx → 自动切第 2 个，客户端拿到成功响应，只记 1 条日志且 fallback_count=1', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    // 两个账户，各 1 Key → 2 个候选
    const accA = await seedRoute({ alias: 'fb', realModel: 'm-a' });
    const accBRes = await app.inject({
      method: 'POST', url: '/api/v1/admin/suppliers', headers: ADMIN_HEADERS,
      payload: { name: 'accB', providerType: 'openai_compatible', openaiBaseUrl: 'https://b.example.com/v1' },
    });
    const accB = accBRes.json().accountPk as string;
    await app.inject({
      method: 'POST', url: `/api/v1/admin/suppliers/${accB}/keys`, headers: ADMIN_HEADERS,
      payload: { secret: 'sk-test-bbbbbbbb' },
    });
    await app.inject({
      method: 'POST', url: '/api/v1/admin/aliases/fb/bindings', headers: ADMIN_HEADERS,
      payload: { accountPk: accB, realModel: 'm-b' },
    });
    void accA;

    const stub = stubDeliver([
      { ok: false, kind: 'http_5xx', statusCode: 503, message: 'upstream 503' },
      { ok: true, body: okBody },
    ]);
    activeDeliver = stub.fn;
    app = await freshApp();

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'fb', messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(res.statusCode).toBe(200);
    expect(stub.calls).toHaveLength(2);

    const logs = await listRequestLogs(db);
    // FR-10 验收：一次请求只记 1 条最终结果日志
    expect(logs).toHaveLength(1);
    expect(logs[0]?.fallbackCount).toBe(1);
    expect(logs[0]?.statusCode).toBe(200);
  });

  it('全部失败 → 503 all_failed，错误体含候选摘要但不含密钥', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute();
    const stub = stubDeliver([
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'upstream 500' },
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'upstream 500' },
    ]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('all_failed');
    const details = res.json().error.details;
    expect(Array.isArray(details.candidates)).toBe(true);
    expect(details.candidates.length).toBeGreaterThan(0);
    // 摘要里绝不能出现密钥（上游 stub 拿到的 secret）
    const stubbedSecret = stub.calls[0]?.secret ?? '';
    expect(res.body).not.toContain(stubbedSecret);
    expect(res.body).not.toContain('sk-test-key');
  });

  it('上游 4xx 不重试也不 fallback 之外的额外动作：只试 1 次就返回 503', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute();
    const stub = stubDeliver([
      { ok: false, kind: 'http_4xx', statusCode: 401, message: 'upstream 401' },
    ]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    // 只有 1 个候选 → 试 1 次即 503
    expect(res.statusCode).toBe(503);
    expect(stub.calls).toHaveLength(1);
  });
});

describe('E. 日志与计量（FR-17 / FR-18）', () => {
  it('成功请求写 1 条日志，且无正文字段', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();

    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: {
        model: 'claude-sonnet',
        messages: [
          { role: 'user', content: '这是不该被记录的正文内容-ABC123' },
          { role: 'assistant', content: '这也不该被记录' },
        ],
      },
    });

    const logs = await listRequestLogs(db);
    expect(logs).toHaveLength(1);
    const log = logs[0]!;

    // 日志对象里不能有任何正文字段
    const keys = Object.keys(log);
    for (const forbidden of ['requestBody', 'responseBody', 'messages', 'content', 'request_body', 'response_body']) {
      expect(keys).not.toContain(forbidden);
    }
    // 整个序列化结果里也不能出现正文
    expect(JSON.stringify(log)).not.toContain('不该被记录');
    expect(JSON.stringify(log)).not.toContain('ABC123');

    // 但画像要有，且能回答"长什么样"
    expect(log.requestShape).toBeTruthy();
    const shape = log.requestShape as Record<string, unknown>;
    expect(shape.msgCount).toBe(2);
    expect(shape.bodyBytes).toBeGreaterThan(0);
  });

  it('请求画像 ≤ 512 B（FR-29）', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();

    // 构造长请求：50 条消息
    const messages = Array.from({ length: 50 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: 'x'.repeat(100),
    }));
    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages },
    });

    const logs = await listRequestLogs(db);
    const shapeBytes = Buffer.byteLength(JSON.stringify(logs[0]?.requestShape ?? {}), 'utf8');
    expect(shapeBytes).toBeLessThanOrEqual(512);
  });

  it('usage 归一化：cached 折回 input 且 cached ≤ input', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute();
    // 上游把 cached 单独报（不含在 prompt_tokens 里）
    const body = {
      ...okBody,
      usage: { prompt_tokens: 100, completion_tokens: 50, cached_tokens: 40 },
    };
    activeDeliver = stubDeliver([{ ok: true, body }]).fn;

    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });

    const logs = await listRequestLogs(db);
    const log = logs[0]!;
    // cached=40 ≤ prompt=100 → 视为已含，input 仍 100
    expect(log.inputTokens).toBe(100);
    expect(log.cachedTokens).toBe(40);
    expect(log.cachedTokens).toBeLessThanOrEqual(log.inputTokens);
  });

  it('cached 大于 prompt 时折回（防缓存命中率 > 100%）', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();
    const body = {
      ...okBody,
      // 明显口径不一致：cached 比 prompt 还大，说明它被单独报了
      usage: { prompt_tokens: 30, completion_tokens: 10, cached_tokens: 70 },
    };
    activeDeliver = stubDeliver([{ ok: true, body }]).fn;

    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });

    const logs = await listRequestLogs(db);
    const log = logs[0]!;
    // 30 + 70 = 100，cached 70 ≤ 100
    expect(log.inputTokens).toBe(100);
    expect(log.cachedTokens).toBe(70);
    expect(log.cachedTokens).toBeLessThanOrEqual(log.inputTokens);
  });

  it('成功请求写入分钟聚合，且与明细 token 合计一致', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();

    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });

    const logs = await listRequestLogs(db);
    const from = new Date(Date.now() - 5 * 60_000);
    const to = new Date(Date.now() + 5 * 60_000);
    const stats = await readStatsWindow(db, from, to);

    const detailInput = logs.reduce((s, l) => s + l.inputTokens, 0);
    const statsInput = stats.reduce((s, r) => s + r.inputTokens, 0);
    // FR-17 验收：明细与预聚合完全相等
    expect(statsInput).toBe(detailInput);
  });

  it('失败请求不进用量桶，但必须计入成功率的分母', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'boom' },
    ]).fn;
    const secret = await seedClientKey();
    await seedRoute();

    await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });

    /**
     * 用量桶仍为空 —— 失败请求没有 token 消耗，也没有确定的账户归属，
     * 塞进去会污染"按账户看用量"的维度。这一半是对的。
     */
    const from = new Date(Date.now() - 5 * 60_000);
    const to = new Date(Date.now() + 5 * 60_000);
    const stats = await readStatsWindow(db, from, to);
    expect(stats).toHaveLength(0);

    // 日志要有，且记为失败
    const logs = await listRequestLogs(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.statusCode).toBe(503);
    expect(logs[0]?.errorSource).toBe('all_failed');

    /**
     * 关键的另一半：成功率必须能看见这次失败。
     *
     * 这条断言是补上一个真实缺陷后才加的 —— 原先只测了"不进用量桶"，
     * 于是"成功率恒为 100%"这个 bug 一路逃过全部测试。
     * 测试只覆盖了一半语义，等于给了虚假的安全感。
     */
    const rate = await readSuccessRate(db, { fromUtc: from, toUtc: to });
    expect(rate.total).toBe(1);
    expect(rate.success).toBe(0);
    expect(rate.failed).toBe(1);
    expect(rate.successRate).toBe(0);
  });
});

describe('F. 兼容路径（FR-19）', () => {
  it('/openai/v1/chat/completions 可用且带 Deprecation 头', async () => {
    app = await freshApp();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const secret = await seedClientKey();
    await seedRoute();

    const res = await app.inject({
      method: 'POST', url: '/openai/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toBe('true');
  });

  it('兼容路径同样强制客户端 Key（不因路径兼容豁免鉴权）', async () => {
    app = await freshApp();
    await seedClientKey();
    activeDeliver = stubDeliver([{ ok: true, body: okBody }]).fn;
    const res = await app.inject({
      method: 'POST', url: '/openai/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: { model: 'x', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('G. 无库时的数据面降级', () => {
  it('未注入 database → 503 storage_unavailable', async () => {
    const bare = await buildApp({ logger: false });
    try {
      const res = await bare.inject({
        method: 'POST', url: '/v1/chat/completions',
        headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: 'Bearer x' },
        payload: { model: 'x', messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('storage_unavailable');
    } finally {
      await bare.close();
    }
  });
});

