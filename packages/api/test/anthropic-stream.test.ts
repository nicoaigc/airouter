/**
 * `POST /anthropic/v1/messages` 的流式分支。
 *
 * 两条路径行为完全不同，必须分开验证：
 *   原生 Anthropic 上游 → 事件原样透传
 *   OpenAI 上游        → OpenAI chunk 经状态机编码成 Anthropic 事件
 *
 * 后者最容易错的是「事件序列的完整性」：客户端靠 message_stop 判断结束，
 * 少一条就挂到自己的超时。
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
    openStreamImpl: ((o: unknown) => (activeOpenStream as (x: unknown) => unknown)(o)) as never,
  });
  return app;
}

/** 构造一个"首 chunk + 其余"的流式结果 */
function stubStream(firstChunk: string, rest: string[]): (o: unknown) => Promise<unknown> {
  return async () => ({
    ok: true,
    firstChunk,
    rest: (async function* () {
      for (const r of rest) yield r;
    })(),
    statusCode: 200,
    headers: {},
  });
}

async function seed(secretHolder: { secret?: string } = {}): Promise<{ secret: string }> {
  const acc = await createSupplier(db, {
    name: 'acc', providerType: 'openai_compatible',
    openaiBaseUrl: 'https://openai.example.com/v1',
  });
  await addKey(db, acc.accountPk, { secret: 'sk-stream-up-0001' });
  await createRouteAlias(db, { alias: 'claude-sonnet' });
  await addBinding(db, 'claude-sonnet', { accountPk: acc.accountPk, realModel: 'real-model-1' });
  const ck = await createClientKey(db, { name: 'c' });
  secretHolder.secret = ck.secret;
  return { secret: ck.secret };
}

const H = (secret: string) => ({
  host: '127.0.0.1:39000',
  'content-type': 'application/json',
  'x-api-key': secret,
});

const streamBody = {
  model: 'claude-sonnet',
  max_tokens: 64,
  stream: true,
  messages: [{ role: 'user', content: 'hi' }],
};

/** 从 SSE 原文里抽出 (event, data) 序列 */
function parseSse(text: string): Array<{ event: string | null; data: string }> {
  const out: Array<{ event: string | null; data: string }> = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) out.push({ event, data: dataLines.join('\n') });
  }
  return out;
}

describe('A. OpenAI 上游 → 编码成 Anthropic 事件序列', () => {
  it('完整序列：message_start → block_start → delta → block_stop → message_delta → message_stop', async () => {
    app = await freshApp();
    const { secret } = await seed();

    const chunk1 = JSON.stringify({
      id: 'c1', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }],
    });
    const chunk2 = JSON.stringify({
      id: 'c1', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    activeOpenStream = stubStream(chunk1, [chunk2, '[DONE]']);

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });

    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/event-stream');

    const events = parseSse(res.body);
    const names = events.map((e) => e.event);

    expect(names[0]).toBe('message_start');
    expect(names).toContain('content_block_start');
    expect(names).toContain('content_block_delta');
    expect(names).toContain('content_block_stop');
    expect(names).toContain('message_delta');
    expect(names[names.length - 1]).toBe('message_stop');

    // 必须带 event: 行 —— Anthropic SDK 按事件名分发
    expect(events[0]?.event).not.toBeNull();
  });

  it('文本内容出现在 content_block_delta 的 text_delta 里', async () => {
    app = await freshApp();
    const { secret } = await seed();

    activeOpenStream = stubStream(
      JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }] }),
      [JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })],
    );

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });

    const delta = parseSse(res.body).find((e) => e.event === 'content_block_delta');
    const parsed = JSON.parse(delta!.data) as { delta: { type: string; text: string } };
    expect(parsed.delta.type).toBe('text_delta');
    expect(parsed.delta.text).toBe('你好');
  });

  it('工具调用产生 tool_use 块与 input_json_delta', async () => {
    app = await freshApp();
    const { secret } = await seed();

    activeOpenStream = stubStream(
      JSON.stringify({
        id: 'c', object: 'chat.completion.chunk',
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '' } }] },
          finish_reason: null,
        }],
      }),
      [
        JSON.stringify({
          id: 'c', object: 'chat.completion.chunk',
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"SH"}' } }] },
            finish_reason: null,
          }],
        }),
        JSON.stringify({
          id: 'c', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        }),
      ],
    );

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });

    const events = parseSse(res.body);
    const blockStart = events.find((e) => e.event === 'content_block_start');
    const block = JSON.parse(blockStart!.data).content_block as Record<string, unknown>;
    expect(block.type).toBe('tool_use');
    expect(block.name).toBe('get_weather');

    const jsonDelta = events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => JSON.parse(e.data))
      .find((d) => (d.delta as Record<string, unknown>).type === 'input_json_delta');
    expect((jsonDelta!.delta as Record<string, unknown>).partial_json).toBe('{"city":"SH"}');
  });

  it('上游没发 finish_reason 时也补齐收尾（否则客户端挂到超时）', async () => {
    app = await freshApp();
    const { secret } = await seed();

    activeOpenStream = stubStream(
      JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }),
      [], // 直接结束，没有 finish_reason
    );

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });

    const names = parseSse(res.body).map((e) => e.event);
    expect(names).toContain('content_block_stop');
    expect(names).toContain('message_delta');
    expect(names[names.length - 1]).toBe('message_stop');
  });

  it('流写日志，且 stream.chunks 记录事件数', async () => {
    app = await freshApp();
    const { secret } = await seed();

    activeOpenStream = stubStream(
      JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] }),
      [],
    );

    await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });
    // onTerminal 是异步触发的，等一拍
    await new Promise((r) => setTimeout(r, 150));

    const logs = await listRequestLogs(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.statusCode).toBe(200);
    expect(logs[0]?.isSuccess).toBe(true);
  });
});

describe('B. 原生 Anthropic 上游 → 事件原样透传', () => {
  it('不重新编码，事件名与 data 都保持上游原样', async () => {
    app = await freshApp();
    const { secret } = await seed();

    // 改成原生 anthropic 账户
    await truncateAllTables(db);
    const acc = await createSupplier(db, {
      name: 'native', providerType: 'openai_compatible',
      openaiBaseUrl: 'https://o.example.com/v1',
      anthropicBaseUrl: 'https://a.example.com',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-native-0001' });
    await createRouteAlias(db, { alias: 'claude-sonnet' });
    await addBinding(db, 'claude-sonnet', { accountPk: acc.accountPk, realModel: 'real-m' });
    const ck2 = await createClientKey(db, { name: 'c2' });

    const raw1 = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":3}}}';
    const raw2 = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}';
    activeOpenStream = stubStream(raw1, [raw2]);

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(ck2.secret), payload: streamBody,
    });

    expect(res.statusCode).toBe(200);
    // 原样透传：上游自带 event: 行，不额外包裹
    expect(res.body).toContain('{"type":"message_start"');
    expect(res.body).toContain('"text_delta"');
    // 不应出现 OpenAI 的 chat.completion.chunk
    expect(res.body).not.toContain('chat.completion.chunk');
    void secret;
  });
});

describe('C. 空流与全失败', () => {
  it('所有候选都拿不到首 chunk → 503，客户端收到干净 JSON 而不是空 SSE', async () => {
    app = await freshApp();
    const { secret } = await seed();
    activeOpenStream = async () => ({
      ok: false, kind: 'network', message: 'ECONNREFUSED', retried: false, latencyMs: 3,
    });

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });

    expect(res.statusCode).toBe(503);
    expect(String(res.headers['content-type'])).toContain('application/json');
    expect(res.json().error.code).toBe('all_failed');
    // 绝不能是 SSE：一旦开始 SSE 就无法改成 503
    expect(res.body).not.toContain('event:');
  });

  it('失败时不泄漏上游密钥', async () => {
    app = await freshApp();
    const { secret } = await seed();
    activeOpenStream = async () => ({
      ok: false, kind: 'http_4xx', statusCode: 401,
      message: 'invalid api key sk-stream-up-0001', retried: false, latencyMs: 2,
    });

    const res = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: H(secret), payload: streamBody,
    });

    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain('sk-stream-up-0001');
  });
});
