/**
 * FR-19 兼容路径回归测试。
 *
 * 重点不是"旧路径能通"，而是三件容易悄悄坏掉的事：
 *   1. 规范路径不能被误标弃用；
 *   2. 管理面兼容路径不能豁免本机边界；
 *   3. /api/v1/admin/* 是规范路径，绝不能被重写规则吃掉（否则绕过跨站防护）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, rewriteLegacyPath, isLegacyPath } from '@airouter/api';

describe('rewriteLegacyPath 映射表', () => {
  it.each([
    ['/openai/v1/chat/completions', '/v1/chat/completions'],
    ['/openai/v1/models?q=1', '/v1/models?q=1'],
    ['/anthropic/v1/messages', '/v1/messages'],
    ['/api/v1/models', '/v1/models'],
    ['/api/v1/chat/completions', '/v1/chat/completions'],
    ['/api/admin/suppliers', '/api/v1/admin/suppliers'],
    ['/api/admin/suppliers/:id/keys?limit=5', '/api/v1/admin/suppliers/:id/keys?limit=5'],
  ])('%s → %s', (from, to) => {
    expect(rewriteLegacyPath(from)).toBe(to);
  });

  it.each([
    '/v1/models',
    '/v1/messages',
    '/v1/chat/completions',
    '/api/v1/admin',
    '/api/v1/admin/suppliers',
    '/api/v1/admin/model-catalog/refresh',
    '/api/v1-adminor', // 前缀必须按路径段匹配，不能按字符串前缀
    '/health',
    '/ready',
    '/api/v1/admin%2Fmodel-catalog%2Frefresh', // RV-10 编码路径：不得重写
    '/API/V1/ADMIN/suppliers', // 大小写变体同样不得重写
  ])('%s 是规范路径，保持原样', (url) => {
    expect(rewriteLegacyPath(url)).toBe(url);
    expect(isLegacyPath(url)).toBe(false);
  });

  it('旧路径 isLegacyPath 为 true', () => {
    expect(isLegacyPath('/openai/v1/models')).toBe(true);
    expect(isLegacyPath('/api/admin/suppliers')).toBe(true);
  });
});

describe('HTTP 层的弃用头与鉴权（无库模式）', () => {
  let app: FastifyInstance;

  const auth = { host: '127.0.0.1:39000', authorization: 'Bearer x' };
  const adminGet = { host: '127.0.0.1:39000' };
  const adminPost = {
    host: '127.0.0.1:39000',
    'x-airouter-local': '1',
    'content-type': 'application/json',
  };

  beforeAll(async () => {
    app = await buildApp({ logger: false });
  });

  afterAll(async () => {
    await app.close();
  });

  it('规范路径 /v1/models 不带弃用头', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/models', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toBeUndefined();
  });

  it.each([
    '/openai/v1/models',
    '/api/v1/models',
  ])('%s 可用且带 Deprecation / Sunset', async (url) => {
    const res = await app.inject({ method: 'GET', url, headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toBe('true');
    expect(res.headers.sunset).toBe('AIRouter v2.0');
  });

  it('query 在重写后保留', async () => {
    const res = await app.inject({
      method: 'GET', url: '/openai/v1/models?verbose=1', headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toBe('true');
  });

  it('/anthropic/v1/messages 命中无库兜底且带弃用头，/v1/messages 不带', async () => {
    const body = { model: 'x', messages: [{ role: 'user', content: 'hi' }] };
    const legacy = await app.inject({
      method: 'POST', url: '/anthropic/v1/messages', headers: auth, payload: body,
    });
    expect(legacy.statusCode).toBe(503);
    expect(legacy.headers.deprecation).toBe('true');

    const canonical = await app.inject({
      method: 'POST', url: '/v1/messages', headers: auth, payload: body,
    });
    expect(canonical.statusCode).toBe(503);
    expect(canonical.headers.deprecation).toBeUndefined();
  });

  it('/api/admin/* 重写到管理面且带弃用头（不再是 501 占位）', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/suppliers', headers: adminGet });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('storage_unavailable');
    expect(res.headers.deprecation).toBe('true');
  });

  it('管理面兼容路径不豁免本机边界：缺自定义头仍 403', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/admin/suppliers',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('missing_local_header');
  });

  it('/api/v1/admin/* 未被重写：合法请求不带弃用头且边界仍生效', async () => {
    const ok = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog/refresh',
      headers: adminPost, payload: {},
    });
    expect(ok.statusCode).toBe(503);
    expect(ok.headers.deprecation).toBeUndefined();

    const blocked = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog/refresh',
      headers: { host: 'evil.example', 'x-airouter-local': '1', 'content-type': 'application/json' },
      payload: {},
    });
    expect(blocked.statusCode).toBe(403);
  });

  it('RV-10：%2F 编码的管理面路径不得因重写而脱离边界判定', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin%2Fmodel-catalog%2Frefresh',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json' },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('missing_local_header');
  });
});
