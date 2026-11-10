/**
 * 请求体上限与 413 的可观测性（FR-02 / NFR-19 / D-28）。
 *
 * ── 为什么这组测试值得存在 ──
 * 413 是一个**双重隐形**的失败：
 *
 *  1. **功能隐形**：Fastify 默认 `bodyLimit` 是 1 MiB，而原项目（FastAPI）
 *     从不限制。迁移后它成了没人注意到的功能退化 —— 实测一张 1 MB 截图
 *     （base64 后约 1.37 MB）就被拒，而"把截图丢给 agent 看"是本网关
 *     最常见的用法之一。用户只会看到 413，不知道是我们设的限。
 *
 *  2. **日志隐形**：413 发生在 onRequest 之后、handler 之前，数据面的
 *     `safeLog` 根本没机会执行。于是后台日志页干净得像什么都没发生，
 *     排障时无从判断"是我发太大了，还是网关坏了"。
 *
 * 两条都必须用可执行断言守住，而不是靠注释里的约定。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { ERROR_CODES } from '@airouter/contracts';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listRequestLogs,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance | undefined;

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
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

/** 构造一个恰好略大于 limit 的 JSON 请求体 */
function bodyOf(bytes: number): string {
  const overhead = '{"model":"m","messages":[{"role":"user","content":""}]}'.length;
  return `{"model":"m","messages":[{"role":"user","content":"${'x'.repeat(Math.max(0, bytes - overhead))}"}]}`;
}

async function postJson(a: FastifyInstance, payload: string) {
  return a.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      host: '127.0.0.1:39000',
      'content-type': 'application/json',
      authorization: 'Bearer sk-whatever',
    },
    payload,
  });
}

describe('A. 上限可配，默认值不再是 Fastify 的 1 MiB', () => {
  it('默认上限能容纳 1 MB 截图（旧 1 MiB 会 413 的那个场景）', async () => {
    /**
     * 这条是**回归的核心**：直接对着当初踩到的真实场景写。
     * 一张 1 MB 图片 base64 后约 1.37 MB，旧默认值（1,048,576 B）必拒。
     */
    app = await buildApp({ logger: false, database: db });
    const payload = bodyOf(1_400_000);
    expect(payload.length).toBeGreaterThan(1_048_576);

    const res = await postJson(app, payload);
    // 不要求 200（没有上游/Key），只要求**不是 413** —— 体积这一关过了
    expect(res.statusCode).not.toBe(413);
  });

  it('默认上限能容纳 40 MiB 长会话（真实 agent transcript 的实测体量）', async () => {
    /**
     * ── 这条是第二轮修复的核心 ──
     * 第一版把默认值定成 16 MiB，理由是"三五张截图"。但真实长会话的体量
     * 由**工具调用历史**主导：实测本机一个 agent 会话的 transcript 达
     * **40.6 MiB**（function_call / result 占 30 MiB），16 MiB 仍然会 413。
     *
     * 换个小默认值等于换个地方再撞一次墙，所以这条断言必须存在 ——
     * 它锁的是"默认值 > 实测长会话体量"，而不是某个具体数字。
     */
    app = await buildApp({ logger: false, database: db });
    const payload = bodyOf(41 * 1024 * 1024);

    const res = await postJson(app, payload);
    expect(res.statusCode).not.toBe(413);
  }, 30_000);

  it('显式调小后按新上限拒绝（证明配置真的生效，不是写死的）', async () => {
    app = await buildApp({ logger: false, database: db, bodyLimit: 64 * 1024 });
    const res = await postJson(app, bodyOf(80_000));
    expect(res.statusCode).toBe(413);
  });

  it('调大后同样的体量就通过（不是恒拒）', async () => {
    app = await buildApp({ logger: false, database: db, bodyLimit: 2 * 1024 * 1024 });
    const res = await postJson(app, bodyOf(1_400_000));
    expect(res.statusCode).not.toBe(413);
  });
});

describe('B. 413 用专用错误码，不与参数错误混淆', () => {
  it('code 是 payload_too_large，且 details 带尺寸与上限', async () => {
    app = await buildApp({ logger: false, database: db, bodyLimit: 64 * 1024 });
    const res = await postJson(app, bodyOf(80_000));

    expect(res.statusCode).toBe(413);
    const body = res.json() as {
      error: { code: string; message: string; trace_id: string; details?: Record<string, unknown> };
    };
    /**
     * 不复用 `invalid_request`：那个码会让人去查 JSON 语法与必填字段，
     * 而真实原因是体积 —— 排查方向完全错，代价是白跑一圈。
     */
    expect(body.error.code).toBe(ERROR_CODES.PAYLOAD_TOO_LARGE);
    expect(body.error.code).not.toBe(ERROR_CODES.INVALID_REQUEST);
    // message 必须说清"上限多少 MiB"，否则用户只能猜
    expect(body.error.message).toMatch(/MiB|limit/i);
    expect(body.error.details?.bodyLimitBytes).toBe(64 * 1024);
    // trace_id 仍然要有，否则无法与日志对上
    expect(typeof body.error.trace_id).toBe('string');
  });

  it('不泄漏正文（D-14）：响应体里不出现请求内容', async () => {
    app = await buildApp({ logger: false, database: db, bodyLimit: 8 * 1024 });
    const secretText = 'CANARY-DO-NOT-LEAK';
    const payload = `{"model":"m","messages":[{"role":"user","content":"${secretText}${'x'.repeat(20_000)}"}]}`;
    const res = await postJson(app, payload);
    expect(res.statusCode).toBe(413);
    expect(res.body).not.toContain(secretText);
  });
});

describe('C. 413 必须落日志（否则后台完全看不到）', () => {
  it('被 413 拒掉的请求会写一条 request_logs，errorSource=payload_too_large', async () => {
    app = await buildApp({ logger: false, database: db, bodyLimit: 64 * 1024 });
    const res = await postJson(app, bodyOf(80_000));
    expect(res.statusCode).toBe(413);

    /**
     * 补写是 fire-and-forget（不阻塞响应），所以要给一点时间让写入完成。
     * 轮询而不是固定 sleep：固定等待要么拖慢整套测试，要么在慢机器上偶发失败。
     */
    let logs = await listRequestLogs(db);
    for (let i = 0; i < 50 && logs.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      logs = await listRequestLogs(db);
    }

    expect(logs.length).toBe(1);
    expect(logs[0]?.statusCode).toBe(413);
    expect(logs[0]?.errorSource).toBe('payload_too_large');
    // body 没解析 → 不可能知道是哪个客户端 Key；编一个值会污染对账口径
    expect(logs[0]?.clientKeyPk).toBeNull();
  });

  it('日志的 trace_id 与响应体里的 trace_id 一致（能对上）', async () => {
    app = await buildApp({ logger: false, database: db, bodyLimit: 64 * 1024 });
    const res = await postJson(app, bodyOf(80_000));
    const traceId = (res.json() as { error: { trace_id: string } }).error.trace_id;

    let logs = await listRequestLogs(db);
    for (let i = 0; i < 50 && logs.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      logs = await listRequestLogs(db);
    }
    expect(logs[0]?.traceId).toBe(traceId);
  });

  it('未接数据库时不崩（补日志是可选增强，不能拖垮主链路）', async () => {
    /**
     * buildApp 在无库分支下也会走到 setErrorHandler。补日志必须
     * `if (options.database)` 守卫 —— 否则一个"发太大"的请求
     * 会因为日志写不出去而变成 500，把 4xx 升级成 5xx。
     */
    app = await buildApp({ logger: false, bodyLimit: 8 * 1024 });
    const res = await postJson(app, bodyOf(20_000));
    expect(res.statusCode).toBe(413);
  });
});
