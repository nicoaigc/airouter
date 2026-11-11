/**
 * 运行时插件登录端点（D-31）。
 *
 * 这组测试用**真实的可执行插件**（由 `plugin-fixture.ts` 写进临时目录），
 * 而不是打桩 —— 因为这一段的价值恰恰在"跨进程边界调插件"：
 * `authorize` 抛错、`callback` 挂起、`auth.set` 回写，都是真实插件会做的事，
 * 桩掉就只剩"我自己写的 mock 按我自己写的约定工作"。
 *
 * 夹具与「启用语义」那组共用，见 `plugin-fixture.ts` 头注释。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  listAllPluginCredentials,
  getPluginCredential,
  setAccountPluginProvider,
} from '@airouter/storage';
import { ADMIN, createPluginFixture, type PluginFixture } from './plugin-fixture';

let F: PluginFixture;

beforeAll(async () => {
  F = await createPluginFixture();
}, 60_000);

afterAll(async () => {
  await F.dispose();
});

beforeEach(async () => {
  await F.reset();
});

describe('A. 登录方式与状态', () => {
  it('返回插件声明的 provider 与登录方式', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN });
      expect(res.statusCode).toBe(200);
      const body = res.json();

      expect(body.loaded).toBe(true);
      expect(body.declaredProviders).toEqual(['demo']);
      expect(body.methods).toHaveLength(1);
      expect(body.methods[0].provider).toBe('demo');
      expect(body.methods[0].methods).toHaveLength(2);
      expect(body.methods[0].methods[0].label).toContain('手机验证码');
      /* 初始没凭据 */
      expect(body.credentials).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('插件加载失败时仍返回声明的 provider，并带上失败原因', async () => {
    /**
     * 只回错误码会让"为什么登录按钮是灰的"无从判断。
     * 声明信息来自清单（不需要插件实例），所以能如实给出。
     */
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.loaded).toBe(false);
      expect(body.declaredProviders).toEqual(['demo']);
      expect(body.loadError).toContain('not enabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未知插件 → 404', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins/ghost/auth', headers: ADMIN });
      expect(res.statusCode).toBe(404);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. 手机验证码全流程', () => {
  it('start → 提交正确码 → success 且凭据落库', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { provider: 'demo', methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      expect(start.statusCode).toBe(200);
      const view = start.json();
      expect(view.state).toBe('awaiting_input');
      expect(view.instructions).toContain('138****8000');

      const submit = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: { code: '888888' },
      });
      expect(submit.statusCode).toBe(200);
      expect(submit.json().state).toBe('success');

      /**
       * 凭据必须落库（这是"下次重启后不用重新登录"的前提）。
       * 同时 `type:'oauth'` 不能被写进 meta —— 那是形状而非元数据。
       */
      const cred = await getPluginCredential(F.db, 'demo-runtime', 'demo');
      expect(cred).not.toBeNull();
      expect(cred!.accessToken).toBe('access-token-demo');
      expect(cred!.refreshToken).toBe('refresh-token-demo');
      expect(cred!.accountId).toBe('138****8000');
      expect(cred!.meta).toEqual({ device_id: 'dev-xyz' });
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('验证码错误 → failed，且不回写凭据', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      const view = start.json();

      const submit = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: { code: '000000' },
      });
      /* 会话状态是 failed，但 HTTP 本身是 200（这不是服务端错误） */
      expect(submit.statusCode).toBe(200);
      expect(submit.json().state).toBe('failed');
      expect(submit.json().error).toBe('验证码错误');
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('authorize 抛错 → **400 + 插件原文**，不是 500', async () => {
    /**
     * 这条是这个端点最重要的行为。
     *
     * 插件用 throw 表达"手机号格式不对"。若让它冒到全局错误处理器，
     * 使用者只会看到 `internal error`，而真实原因就在抛出的消息里 ——
     * 白白多排查一轮，还会误以为是网关坏了。
     */
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '123' } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toContain('11 位手机号');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('缺 code → 400（不让空串打到插件）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      const view = start.json();
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('轮询未知会话 → 404', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/plugins/demo-runtime/auth/sessions/deadbeef',
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 浏览器 OAuth（auto 型）', () => {
  it('start 立即返回 pending 与 url，不等回调', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 1, inputs: {} },
      });
      expect(res.statusCode).toBe(200);
      const view = res.json();
      /**
       * 这条用例的真实价值：如果实现里 await 了 callback，
       * 这个请求会一直挂着直到超时 —— 而那正是"点了登录界面转圈"的成因。
       */
      expect(view.state).toBe('pending');
      expect(view.url).toContain('127.0.0.1:19999');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 登出与凭据总览', () => {
  it('登录后登出 → 凭据删除，摘要为空', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      const view = start.json();
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: { code: '888888' },
      });
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).not.toBeNull();

      const out = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN,
      });
      expect(out.statusCode).toBe(200);
      expect(out.json().cleared).toBe(1);
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('凭据总览不含任何 token 明文', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      const view = start.json();
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: { code: '888888' },
      });

      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugin-credentials', headers: ADMIN });
      expect(res.statusCode).toBe(200);
      const rows = res.json().data;
      expect(rows).toHaveLength(1);

      const raw = res.body;
      expect(raw).not.toContain('access-token-demo');
      expect(raw).not.toContain('refresh-token-demo');
      expect(rows[0].hasAccess).toBe(true);
      expect(rows[0].accountId).toBe('138****8000');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('provider 未声明时拒绝（不把请求转给插件的匹配逻辑）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { provider: 'not-declared', methodIndex: 0, inputs: {} },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toContain('not declared');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('F. 数据面：插件账户走插件 fetch', () => {
  it('注册了运行时插件后，未登录的插件账户明确报 not_logged_in', async () => {
    /**
     * 这条锁的是"不要把过期/不存在的 token 拿去撞上游"。
     * 拿空 token 请求会得到 401，然后被熔断按 auth 类冻结 1 小时 ——
     * 一次"还没登录"被放大成"这个 Key 坏了一小时"。
     */
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const { createSupplier, createRouteAlias, addBinding, createClientKey, addExternalKey } =
        await import('@airouter/admin');
      const supplier = await createSupplier(F.db, {
        name: 'plugin:demo-runtime',
        providerType: 'plugin:demo-runtime',
        openaiBaseUrl: 'https://demo.example.com',
      });
      /**
       * 账户上的 pluginProvider 是**显式**的：一个插件包可能声明多个
       * provider（国内版/国际版是两个账号），从 id 猜会发错通道。
       */
      await setAccountPluginProvider(F.db, supplier.accountPk, 'demo');
      await addExternalKey(F.db, supplier.accountPk, 'placeholder', 'plugin credential');
      const clientKey = await createClientKey(F.db, { name: 'c' });
      await createRouteAlias(F.db, { alias: 'rt' });
      await addBinding(F.db, 'rt', { accountPk: supplier.accountPk, realModel: 'demo-fast', priority: 10 });

      const res = await app.inject({
        method: 'POST', url: '/v1/chat/completions',
        headers: { host: '127.0.0.1:39000', authorization: `Bearer ${clientKey.secret}`, 'content-type': 'application/json' },
        payload: { model: 'rt', messages: [{ role: 'user', content: 'hi' }] },
      });

      const body = res.json();
      expect(body.error.details.candidates[0].kind).toBe('not_logged_in');
      expect(body.error.details.candidates[0].reason).toContain('login');
      /* 占位的 Key 不应被当成可用凭据（凭据在插件闭包里） */
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('登录后同一条路径能走通插件 fetch', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /* 先完成登录 */
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      const view = start.json();
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: { code: '888888' },
      });

      const { createSupplier, createRouteAlias, addBinding, createClientKey, addExternalKey } =
        await import('@airouter/admin');
      const supplier = await createSupplier(F.db, {
        name: 'plugin:demo-runtime',
        providerType: 'plugin:demo-runtime',
        openaiBaseUrl: 'https://demo.example.com',
      });
      await setAccountPluginProvider(F.db, supplier.accountPk, 'demo');
      await addExternalKey(F.db, supplier.accountPk, 'placeholder', 'plugin credential');
      const clientKey = await createClientKey(F.db, { name: 'c' });
      await createRouteAlias(F.db, { alias: 'rt2' });
      await addBinding(F.db, 'rt2', { accountPk: supplier.accountPk, realModel: 'demo-fast', priority: 10 });

      const res = await app.inject({
        method: 'POST', url: '/v1/chat/completions',
        headers: { host: '127.0.0.1:39000', authorization: `Bearer ${clientKey.secret}`, 'content-type': 'application/json' },
        payload: { model: 'rt2', messages: [{ role: 'user', content: 'hi' }] },
      });

      /**
       * 插件 fetch 拿到的是**插件自己闭包里的 token**（access-token-demo），
       * 而请求体里塞的 `placeholder` 与它无关。
       * 这证明数据面确实走了插件路径，而不是拿账户 Key 去直连。
       */
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const text = JSON.stringify(body);
      expect(text).toContain('access-token-demo');
      expect(text).not.toContain('placeholder');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('凭据列表反映登录状态（供前端判断"还要不要登录"）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const before = await app.inject({ method: 'GET', url: '/api/v1/admin/plugin-credentials', headers: ADMIN });
      expect(before.json().data).toEqual([]);

      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      const view = start.json();
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${view.sessionId}/code`,
        headers: ADMIN,
        payload: { code: '888888' },
      });

      const after = await app.inject({ method: 'GET', url: '/api/v1/admin/plugin-credentials', headers: ADMIN });
      expect(after.json().data).toHaveLength(1);
      expect((await listAllPluginCredentials(F.db))[0]!.expired).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
