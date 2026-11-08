import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { createPluginRegistry } from '@airouter/plugins';

let app: FastifyInstance;

const validHeaders = {
  'x-airouter-local': '1',
  'content-type': 'application/json',
  host: '127.0.0.1:39000',
};

beforeEach(async () => { app = await buildApp({ plugins: createPluginRegistry() }); });
afterEach(async () => { await app.close(); });

describe('NFR-16 本机边界', () => {
  it('管理面写操作缺自定义头 → 403，且不进入 handler', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog/refresh',
      headers: { 'content-type': 'application/json', host: '127.0.0.1:39000' },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
    expect(res.json().error.details.reason).toBe('missing_local_header');
  });

  it('跨站 no-cors 式简单请求 → 403（无 application/json）', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/admin/suppliers',
      headers: { 'x-airouter-local': '1', 'content-type': 'text/plain', host: '127.0.0.1:39000' },
      payload: 'x',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('non_json_content_type');
  });

  it('Origin 跨站 → 403', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/p/enable',
      headers: { ...validHeaders, origin: 'http://evil.example' }, payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('cross_site_origin');
  });

  it('合法本机写请求通过边界（不再被 403 拦）', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog/refresh',
      headers: validHeaders, payload: {},
    });
    /**
     * 本用例的意图是"边界放行了"，不是"这个端点返回什么"。
     *
     * 原先断言 501 占位，但这个端点已经真实实现（FR-27）——
     * 继续断言 501 会把"功能上线"误判成"测试失败"。
     * 改成"不是 403"：这才是边界测试该管的事，
     * 端点自身的状态码由该端点的测试负责。
     */
    expect(res.statusCode).not.toBe(403);
  });

  it('探针免自定义头，且不返回配置 / 版本敏感信息', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('RV-10：DNS rebinding 下管理面 GET 同样被拒（原实现只校验写操作）', async () => {
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/plugins',
      headers: { host: 'evil.example:39000', origin: 'http://evil.example:39000' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details.reason).toBe('invalid_host');
  });

  it('RV-10：本机 Host 的管理面 GET 正常放行', async () => {
    const res = await app.inject({
      method: 'GET', url: '/api/v1/admin/plugins',
      headers: { host: '127.0.0.1:39000' },
    });
    expect(res.statusCode).toBe(200);
  });

  it('RV-10：本机前端 dev server 端口不同（39001）不被误判为跨站', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/model-catalog/refresh',
      headers: { ...validHeaders, origin: 'http://127.0.0.1:39001' }, payload: {},
    });
    // 同上：边界放行即可，不关心端点自身状态码
    expect(res.statusCode).not.toBe(403);
  });

  it('RV-10：百分号编码路径不得绕过前缀判定', async () => {
    // 即便 Fastify 自身路由未命中，边界层也须识别为管理面请求
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin%2Fmodel-catalog%2Frefresh',
      headers: { 'content-type': 'application/json', host: '127.0.0.1:39000' }, payload: {},
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('FR-02 数据面无匿名放行 / FR-23 插件列表零凭据', () => {
  it('GET /v1/models 无 Bearer → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('client_key_missing');
  });

  it('默认配置下插件全部停用（候选为 0），列表不含任何凭据字段', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins' });
    expect(res.statusCode).toBe(200);
    /**
     * 断言"全部停用"而不是"列表为空"。
     *
     * 原先断言 `data` 为空，那时还没有插件目录加载器。
     * 现在 `plugins/` 里放着示例清单，列表会有内容 ——
     * 但**每一条的 enabled 都是 false**，这才是 PRD 的实质要求
     * （"默认全部停用、逐个手动启用"）。
     */
    const list = res.json().data as Array<{ enabled: boolean }>;
    expect(list.every((p) => p.enabled === false)).toBe(true);
    // 绝不含凭据字段
    expect(JSON.stringify(res.json())).not.toMatch(/accessToken|oauth_token|"secret"/i);
  });
});
