import { describe, it, expect } from 'vitest';
import { buildApp } from '@airouter/api';

/**
 * RV-12 / RV-17：M0 骨架的两处可观测性缺陷。
 *  - 5xx 曾把内部错误原文（SQL / 文件路径 / 上游主机）回传客户端；
 *  - /ready 在数据库未连接时仍返回 ready，就绪探针形同虚设。
 */
describe('RV-12 NFR-02：5xx 不得回显内部细节', () => {
  it('抛出的内部错误原文被替换为固定文案，且仍带 trace_id', async () => {
    const app = await buildApp();
    app.get('/__boom', async () => {
      throw new Error('relation "accounts" does not exist at /home/u/src/db.ts:42');
    });
    const res = await app.inject({ method: 'GET', url: '/__boom' });
    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).not.toMatch(/relation|db\.ts|\/home\//);
    expect(body.error.trace_id).toMatch(/^[0-9a-f-]{36}$/);
    await app.close();
  });

  it('4xx 仍回显可操作性提示（不牺牲排障）', async () => {
    const app = await buildApp();
    app.post('/__bad', async () => {
      const err = Object.assign(new Error('body.model is required'), { statusCode: 422 });
      throw err;
    });
    const res = await app.inject({
      method: 'POST', url: '/__bad',
      headers: { 'content-type': 'application/json' }, payload: {},
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('body.model');
    await app.close();
  });
});

describe('RV-17 NFR-09：/ready 必须反映依赖真实可用性', () => {
  it('数据库探针失败 → 503 degraded', async () => {
    const app = await buildApp({ readiness: { database: async () => false } });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('degraded');
    expect(res.json().checks.database).toBe('unavailable');
    await app.close();
  });

  it('数据库探针成功 → 200 ready', async () => {
    const app = await buildApp({ readiness: { database: async () => true } });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json().checks.database).toBe('ok');
    await app.close();
  });

  it('未配置数据库 → 503 degraded + not_configured（M1 起库是必需品，不再视为 ready）', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/ready' });
    // M1 语义收紧：无库不是"可选模式"，是配置缺失。谎报 ready 会把流量
    // 打给一个服务不了的服务，正是 RV-17 要消除的问题。
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('degraded');
    expect(res.json().checks.database).toBe('not_configured');
    await app.close();
  });
});

describe('RV-18 NFR-09：trace_id 进响应头，便于不解析 body 对日志', () => {
  it('每个响应都带 X-Trace-Id', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.headers['x-trace-id']).toMatch(/^[0-9a-f-]{36}$/);
    await app.close();
  });
});

describe('RV-19 404 走统一错误体', () => {
  it('未知路由返回 { error: { code, trace_id } } 而非 Fastify 默认结构', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/chat/completions' });
    expect(res.statusCode).toBe(404);
    const body = res.json();
    expect(body.error.code).toBe('not_found');
    expect(body.error.trace_id).toBeTruthy();
    await app.close();
  });
});
