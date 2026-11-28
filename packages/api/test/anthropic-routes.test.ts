/**
 * `POST /anthropic/v1/messages` 端到端测试（FR-08）。
 *
 * 覆盖「协议分支」这件最容易写错的事：
 *   账户配了 anthropicBaseUrl → 原生透传，零转换
 *   账户只配 openaiBaseUrl  → 转成 OpenAI 请求，响应再转回来
 *
 * 以及 Anthropic 特有的 401 语义（x-api-key 头，不是 Bearer）。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  findClientKeyByHash,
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
let activeDeliver: unknown = null;
let activeOpenStream: unknown = null;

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
  activeDeliver = null;
  activeOpenStream = null;
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined as unknown as FastifyInstance;
  }
});

async function freshApp(): Promise<FastifyInstance> {
  if (app) await app.close();
  app = await buildApp({
    logger: false,
    database: db,
    deliverImpl: ((o: unknown) => (activeDeliver as (x: unknown) => unknown)(o)) as never,
    openStreamImpl: ((o: unknown) => (activeOpenStream as (x: unknown) => unknown)(o)) as never,
  });
  return app;
}

/** 记录每次投递收到的参数，用于断言"上游拿到了什么" */
interface DeliverCall {
  baseUrl: string;
  path: string;
  authStyle: string;
  body: Record<string, unknown>;
}

function stubDeliver(responses: Array<unknown>): { fn: (o: DeliverCall) => Promise<unknown>; calls: DeliverCall[] } {
  const calls: DeliverCall[] = [];
  let i = 0;
  return {
    calls,
    fn: async (o: DeliverCall) => {
      calls.push(o);
      const r = responses[Math.min(i, responses.length - 1)];
      i += 1;
      return r;
    },
  };
}

async function seedClientKey(): Promise<string> {
  const ck = await createClientKey(db, { name: 'anthropic-client' });
  return ck.secret;
}

/** 建一个账户 + 别名 + 绑定。nativeAnthropic=true 时配 anthropicBaseUrl */
async function seedRoute(opts: {
  nativeAnthropic?: boolean;
  authStyle?: 'bearer' | 'x-api-key';
} = {}): Promise<{ accountPk: string }> {
  const acc = await createSupplier(db, {
    name: 'acc',
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://openai.example.com/v1',
    ...(opts.nativeAnthropic
      ? {
          anthropicBaseUrl: 'https://anthropic.example.com',
          ...(opts.authStyle ? { anthropicAuthStyle: opts.authStyle } : {}),
        }
      : {}),
  });
  await addKey(db, acc.accountPk, { secret: 'sk-upstream-test-0001' });
  await createRouteAlias(db, { alias: 'claude-sonnet' });
  await addBinding(db, 'claude-sonnet', { accountPk: acc.accountPk, realModel: 'real-model-1' });
  return { accountPk: acc.accountPk };
}

const anthropicBody = {
  model: 'claude-sonnet',
  max_tokens: 256,
  messages: [{ role: 'user', content: 'hi' }],
};

const anthropicResponse = {
  id: 'msg_abc',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'hello from anthropic' }],
  model: 'real-model-1',
  stop_reason: 'end_turn',
  usage: { input_tokens: 10, output_tokens: 4 },
};

const openAiResponse = {
  id: 'chatcmpl-x',
  object: 'chat.completion',
  created: 1_700_000_000,
  model: 'real-model-1',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: 'hello from openai' },
    finish_reason: 'stop',
  }],
  usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
};

const H = (secret: string) => ({
  host: '127.0.0.1:39000',
  'content-type': 'application/json',
  'x-api-key': secret,
});

describe('A. Anthropic 原生上游（零转换）', () => {
  it('打到 /v1/messages，请求体只改 model，其余原样', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    const stub = stubDeliver([{ ok: true, body: anthropicResponse }]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H(secret),
      payload: { ...anthropicBody, temperature: 0.3 },
    });

    expect(res.statusCode).toBe(200);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.path).toBe('/v1/messages');
    expect(stub.calls[0]?.baseUrl).toBe('https://anthropic.example.com');
    // model 被替换成真实模型名，其余字段（含 temperature）保留
    expect(stub.calls[0]?.body.model).toBe('real-model-1');
    expect(stub.calls[0]?.body.temperature).toBe(0.3);
    expect(stub.calls[0]?.body.max_tokens).toBe(256);
  });

  it('响应体原样透传（不重新序列化丢掉未知字段）', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    activeDeliver = stubDeliver([{
      ok: true,
      body: { ...anthropicResponse, cache_creation_input_tokens: 99, custom_future_field: 'keep-me' },
    }]).fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    const body = res.json();
    expect(body.content[0].text).toBe('hello from anthropic');
    // 不认识的字段必须保留，否则上游加新字段网关就悄悄吃掉
    expect(body.custom_future_field).toBe('keep-me');
  });

  it('认证风格默认 x-api-key', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    const stub = stubDeliver([{ ok: true, body: anthropicResponse }]);
    activeDeliver = stub.fn;

    await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    expect(stub.calls[0]?.authStyle).toBe('x-api-key');
  });

  it('账户显式配 bearer 时按配置走（兼容某些代理）', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true, authStyle: 'bearer' });
    const stub = stubDeliver([{ ok: true, body: anthropicResponse }]);
    activeDeliver = stub.fn;

    await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    expect(stub.calls[0]?.authStyle).toBe('bearer');
  });

  it('usage 归一化：cache_read 折回 input 供统计（payload 保持原样）', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    activeDeliver = stubDeliver([{
      ok: true,
      body: {
        ...anthropicResponse,
        usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 50 },
      },
    }]).fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    // 发给客户端的仍是 Anthropic 口径
    expect(res.json().usage.input_tokens).toBe(10);
    expect(res.json().usage.cache_read_input_tokens).toBe(50);

    const { listRequestLogs } = await import('@airouter/storage');
    const logs = await listRequestLogs(db);
    // 网关内部统计口径：input 含 cached
    expect(logs[0]?.inputTokens).toBe(60);
    expect(logs[0]?.cachedTokens).toBe(50);
  });
});

describe('B. OpenAI 上游（协议转换）', () => {
  it('打到 /v1/chat/completions，请求体被转成 OpenAI 形状', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute();
    const stub = stubDeliver([{ ok: true, body: openAiResponse }]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H(secret),
      payload: { ...anthropicBody, system: 'be terse' },
    });

    expect(res.statusCode).toBe(200);
    expect(stub.calls[0]?.path).toBe('/v1/chat/completions');
    const sent = stub.calls[0]!.body;
    // system 必须提到 messages 首位
    expect((sent.messages as Array<Record<string, unknown>>)[0]).toMatchObject({
      role: 'system', content: 'be terse',
    });
    // max_tokens 映射
    expect(sent.max_tokens).toBe(256);
    // 不应残留 Anthropic 的 system 顶层字段
    expect(sent.system).toBeUndefined();
  });

  it('OpenAI 响应被转回 Anthropic 形状', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute();
    activeDeliver = stubDeliver([{ ok: true, body: openAiResponse }]).fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    const body = res.json();
    expect(body.type).toBe('message');
    expect(body.role).toBe('assistant');
    expect(body.content[0]).toMatchObject({ type: 'text', text: 'hello from openai' });
    expect(body.stop_reason).toBe('end_turn');
    expect(body.usage.input_tokens).toBe(10);
    expect(body.usage.output_tokens).toBe(4);
  });

  it('OpenAI 的 tool_calls 被转成 Anthropic 的 tool_use 块', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute();
    activeDeliver = stubDeliver([{
      ok: true,
      body: {
        ...openAiResponse,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"c":"SH"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      },
    }]).fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    const block = res.json().content[0];
    expect(block.type).toBe('tool_use');
    expect(block.name).toBe('get_weather');
    expect(block.input).toEqual({ c: 'SH' });
    expect(res.json().stop_reason).toBe('tool_use');
  });
});

describe('C. 鉴权与校验', () => {
  it('无 Key → 401 client_key_missing', async () => {
    app = await freshApp();
    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: anthropicBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('client_key_missing');
  });

  it('错 Key → 401 client_key_invalid', async () => {
    app = await freshApp();
    await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H('sk-airouter-wrong'), payload: anthropicBody,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('client_key_invalid');
  });

  it('Authorization: Bearer 也被接受（部分客户端不用 x-api-key）', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    activeDeliver = stubDeliver([{ ok: true, body: anthropicResponse }]).fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: anthropicBody,
    });
    expect(res.statusCode).toBe(200);
  });

  it('缺 max_tokens → 400（Anthropic 必填，不替客户端补默认值）', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H(secret),
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('max_tokens');
  });

  it('缺 model → 400', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H(secret),
      payload: { max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('空 messages → 400', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H(secret),
      payload: { model: 'x', max_tokens: 10, messages: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('别名不存在 → 404 model_not_found', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages',
      headers: H(secret),
      payload: { ...anthropicBody, model: 'ghost' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('model_not_found');
  });
});

describe('D. 容错', () => {
  it('首选 5xx → fallback 到第二个候选', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    const a = await seedRoute({ nativeAnthropic: true });
    // 第二个账户
    const b = await createSupplier(db, {
      name: 'acc2', providerType: 'openai_compatible',
      openaiBaseUrl: 'https://openai2.example.com/v1',
      anthropicBaseUrl: 'https://anthropic2.example.com',
    });
    await addKey(db, b.accountPk, { secret: 'sk-upstream-test-0002' });
    await addBinding(db, 'claude-sonnet', { accountPk: b.accountPk, realModel: 'real-model-2', priority: 20 });

    const stub = stubDeliver([
      { ok: false, kind: 'http_5xx', statusCode: 500, message: 'boom', retried: false, latencyMs: 5 },
      { ok: true, body: anthropicResponse },
    ]);
    activeDeliver = stub.fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });

    expect(res.statusCode).toBe(200);
    expect(stub.calls).toHaveLength(2);
    // 第二次打到第二个账户
    expect(stub.calls[1]?.baseUrl).toBe('https://anthropic2.example.com');
    void a;
  });

  it('全部候选失败 → 503 all_failed，含候选摘要且不含密钥', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    activeDeliver = stubDeliver([
      { ok: false, kind: 'network', message: 'ECONNREFUSED 10.0.0.1:443', retried: false, latencyMs: 3 },
    ]).fn;

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });

    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('all_failed');
    expect(res.json().error.details.candidates).toHaveLength(1);
    // 密钥绝不能出现在错误体里
    expect(res.body).not.toContain('sk-upstream-test-0001');

    // 同一份候选摘要必须落库，否则事后无法归因（本次修复的核心断言）
    const { listRequestLogs } = await import('@airouter/storage');
    const logs = await listRequestLogs(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.failureCandidates).toEqual(res.json().error.details.candidates);
  });

  it('失败请求写日志，且 is_success 为 false', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    activeDeliver = stubDeliver([{ ok: false, kind: 'http_5xx', statusCode: 502, message: 'bad', retried: false, latencyMs: 1 }]).fn;

    await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });

    const { listRequestLogs, readSuccessRate } = await import('@airouter/storage');
    const logs = await listRequestLogs(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.errorSource).toBe('all_failed');
    expect(logs[0]?.isSuccess).toBe(false);

    const rate = await readSuccessRate(db, {
      fromUtc: new Date(Date.now() - 60_000),
      toUtc: new Date(Date.now() + 60_000),
    });
    expect(rate.successRate).toBe(0);
  });
});

describe('E. 兼容路径（FR-19）', () => {
  it('/anthropic/v1/* 带弃用头，规范路径 /v1/messages 不带', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });
    activeDeliver = stubDeliver([{ ok: true, body: anthropicResponse }]).fn;

    const legacy = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.headers.deprecation).toBe('true');
    expect(legacy.headers.sunset).toBe('AIRouter v2.0');

    const canonical = await app.inject({
      method: 'POST', url: '/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    expect(canonical.statusCode).toBe(200);
    expect(canonical.headers.deprecation).toBeUndefined();
  });
});

describe('F. 与 OpenAI 入口共用客户端 Key', () => {
  it('同一把 Key 在两个入口都有效', async () => {
    app = await freshApp();
    const secret = await seedClientKey();
    await seedRoute({ nativeAnthropic: true });

    // Anthropic 入口
    activeDeliver = stubDeliver([{ ok: true, body: anthropicResponse }]).fn;
    const r1 = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: anthropicBody,
    });
    expect(r1.statusCode).toBe(200);

    // OpenAI 入口（同一个 secret）
    activeDeliver = stubDeliver([{ ok: true, body: openAiResponse }]).fn;
    const r2 = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      payload: { model: 'claude-sonnet', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(r2.statusCode).toBe(200);

    // 哈希算法一致才能这样：查一次库确认只有一把 Key
    const { createHash } = await import('node:crypto');
    const found = await findClientKeyByHash(db, createHash('sha256').update(secret, 'utf8').digest('hex'));
    expect(found).not.toBeNull();
  });
});
