/**
 * 启用语义与管理面可见性（D-31 / D-32 / D-33）。
 *
 * ── 这组测试守的是"启用"这两个字的两种含义 ──
 * 运行时插件的启用分两层：
 *   ① `acknowledgedCode` —— 声明同意在本进程执行第三方代码，接口能做到
 *   ② 代码加载           —— 只能靠 `RUNTIME_PLUGINS` + 重启
 *
 * 把两者混成一个 `enabled: true` 会制造一种最难自查的状态：
 * 接口说成功、列表说未启用、登录说 not loaded —— 三处说法不一致，
 * 使用者只会在页面之间反复刷新。
 *
 * 另外守"可见性"：运行时插件曾经因为 `/plugins` 只查声明式注册表而
 * **在页面上完全不存在**，而端点全都是好用的（D-32）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import { PluginRegistry } from '@airouter/plugins';
import { getPluginCredential } from '@airouter/storage';
import { listSuppliers } from '@airouter/admin';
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

describe('E. 启用流程：运行时插件不读本机凭据', () => {
  it('enable 成功并记下 plugin_provider，Key 行留空（等登录）', async () => {
    /**
     * 这条防的是"运行时插件被 materialize 挡下"。
     *
     * `materializePlugin` 读的是 `manifest.subscription`，而运行时清单
     * 里没有这个字段（两者互斥）。若沿用声明式那条路径，启用会立刻
     * 失败在"缺少 subscription 配置"上 —— 而使用者实际要做的是去登录，
     * 那个报错把方向指错了。
     */
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.enabled).toBe(true);
      expect(body.accountKind).toBe('runtime');
      expect(body.nextAction).toBe('login_required');
      expect(body.loginEndpoint).toContain('/auth/start');

      /* 账户已建，且 plugin_provider 正确落库（数据面靠它） */
      const acc = (await listSuppliers(F.db)).find((x) => x.providerType === 'plugin:demo-runtime');
      expect(acc).toBeTruthy();
      expect(acc!.pluginProvider).toBe('demo');

      /* 此刻还没有凭据 —— 投递会明确报 not_logged_in */
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('缺少 acknowledgedCode 时拒绝启用（闸门③）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [] },
      });
      expect(res.statusCode).toBe(400);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('E3. 启用返回值必须反映"代码是否真在进程里"', () => {
  /**
   * ── 这一组针对一个会把人卡死的误导 ──
   * 运行时插件的启用分两层：
   *   ① `acknowledgedCode` —— 接口能做到
   *   ② 代码加载 —— 只能靠 `RUNTIME_PLUGINS` + 重启
   *
   * 原先 enable 恒定返回 `enabled: true`。而没配 `RUNTIME_PLUGINS` 时
   * `rtEntry.plugin` 仍是 null，实测：
   *   POST /plugins/autoclaw/enable → {"enabled": true}
   *   GET  /plugins                 → enabled: false
   *   POST /auth/start              → 404 runtime plugin not loaded
   * 使用者看到"启用成功"、接着登录失败，而真正要做的事（改配置 + 重启）
   * 在界面上一次都没出现过。
   */
  it('代码未加载时：enabled=false + requiresRestart + 可照抄的 RUNTIME_PLUGINS', async () => {
    /* 传空集合 = 声明了启用但代码从未 import（模拟没配 RUNTIME_PLUGINS） */
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      /* 账户与授权仍然成立 —— 这部分确实成功了 */
      expect(res.statusCode).toBe(200);
      const body = res.json();

      /**
       * 但 `enabled` 必须是 false：与列表口径一致。
       * 两处返回不一致时，使用者只会在两个页面之间反复刷新。
       */
      expect(body.enabled).toBe(false);
      expect(body.acknowledged).toBe(true);
      expect(body.requiresRestart).toBe(true);
      expect(body.nextAction).toBe('restart_required');
      /* 必须给出可照抄的完整变量值，而不是只说"去配一下" */
      expect(body.requiredEnv).toMatch(/^RUNTIME_PLUGINS=.*demo-runtime/);
      /**
       * `note` 已改成中文（面向使用者的文案必须是中文），且不再把
       * `RUNTIME_PLUGINS` 说成"必须做"——授权源迁到数据库后（REQ-10），
       * 改环境变量对加载决策毫无作用。所以这里断言的是"说清了现在登录会失败"
       * 与"重启才加载"，而不是某句具体英文。
       */
      expect(body.note).toContain('登录会失败');
      expect(body.note).toContain('重启');
      expect(body.requiredEnvOptional).toBe(true);

      /* 列表口径与 enable 口径必须一致 */
      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (list.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === 'demo-runtime');
      expect(rt!.enabled).toBe(false);

      /* 此时登录确实不可用，且报错说的是"未加载"而非"登录失败" */
      const auth = await app.inject({
        method: 'GET', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN,
      });
      expect(auth.json().loaded).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('代码已加载时：enabled=true 且引导去登录，不返回 requiresRestart', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      const body = res.json();
      expect(body.enabled).toBe(true);
      expect(body.acknowledged).toBe(true);
      expect(body.requiresRestart).toBeUndefined();
      expect(body.nextAction).toBe('login_required');
      expect(body.loginEndpoint).toContain('/auth/start');
      /* 已加载就不该再提 RUNTIME_PLUGINS，否则使用者会以为配错了 */
      expect(body.requiredEnv).toBeUndefined();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('声明式插件的 enabled 语义不受影响（回归）', async () => {
    /**
     * 声明式插件启用时**就**读到了 token，不存在"等代码加载"这回事。
     * 若把运行时那套 `requiresRestart` 泄漏到这条路径上，
     * 会让每次启用声明式插件都提示"需要重启" —— 而它其实是立即生效的。
     */
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const reg = new PluginRegistry();
      reg.register({
        id: 'decl-demo',
        version: '1.0.0',
        protocols: ['openai_chat'],
        permissions: {
          readablePaths: [], allowedOutboundHosts: ['api.demo.example.com'],
          mayDecryptSecrets: false, mayReadSystemCredentials: false,
        },
        subscription: {
          credentialPath: '~/nope.json',
          credentialSource: { kind: 'json_field', fieldPath: 'token' },
          baseUrl: 'https://api.demo.example.com',
          protocol: 'openai_chat',
          authStyle: 'bearer',
          models: [{ id: 'm1' }],
        },
      } as never);
      /* 用一个独立的 app 实例，避免与前面的运行时注册表互相干扰 */
      const app2 = await buildApp({
        logger: false, database: F.db, plugins: reg, pluginDir: F.root(),
      });
      try {
        const res = await app2.inject({
          method: 'POST', url: '/api/v1/admin/plugins/decl-demo/enable', headers: ADMIN,
          payload: { acknowledgedPaths: [] },
        });
        /* 凭据读不到 → 400（该路径本来就要读文件），这本身不是本用例重点 */
        expect([200, 400]).toContain(res.statusCode);
        if (res.statusCode === 200) {
          const body = res.json();
          expect(body.enabled).toBe(true);
          expect(body.requiresRestart).toBeUndefined();
        }
      } finally {
        await app2.close();
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('E2. 管理面可见性：运行时插件必须出现在列表里', () => {
  /**
   * 这一组防的是"能力已实现但不可见"。
   *
   * 运行时插件在 `runtimeRegistry`，声明式在 `registry`，是两个注册表。
   * `/plugins` 最初只回 `registry.summaries()`，结果是：autoclaw 代码
   * 已加载、`/auth` 端点也能用，但**列表里根本没有它** ——
   * 使用者在页面上既看不到、也无从启用、更点不到登录，只能靠 curl。
   */
  it('GET /plugins 合并返回运行时插件，并带 executionModel/providers', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      expect(res.statusCode).toBe(200);
      const list = res.json().data as Array<Record<string, unknown>>;

      const rt = list.find((p) => p.id === 'demo-runtime');
      expect(rt).toBeTruthy();
      expect(rt!.executionModel).toBe('runtime');
      expect(rt!.providers).toEqual(['demo']);
      expect(rt!.enabled).toBe(true);
      /* 运行时插件没有声明式那种清单指纹，哈希走 pinnedSha256 */
      expect(rt!.fingerprint).toBeNull();
      expect(typeof rt!.pinnedSha256).toBe('string');
      /* 加载成功时 loadError 为 null —— 前端靠它区分"没启用"和"加载炸了" */
      expect(rt!.loadError).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未启用（未加载）时仍在列表里，但 enabled=false 且带原因', async () => {
    /**
     * "装了但没开"必须可见：否则使用者不知道有这个插件，
     * 也就不会去启用它。
     */
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (res.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === 'demo-runtime');
      expect(rt).toBeTruthy();
      expect(rt!.enabled).toBe(false);
      expect(String(rt!.loadError)).toContain('not enabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('列表绝不泄漏凭据（合并后仍成立）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /* 先真的登一次，让内存与数据库里都有 token */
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

      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      expect(res.body).not.toContain('access-token-demo');
      expect(res.body).not.toContain('refresh-token-demo');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('停用运行时插件不再 404，并如实要求重启才彻底撤销', async () => {
    /**
     * 只查声明式注册表会让 `POST /plugins/<rt>/disable` 恒 404 ——
     * 而列表里明明有它、也刚从这里启用过。"启用能成、停用说不存在"
     * 是最容易让人以为"是不是点错了"的错位。
     *
     * 同时必须如实说明代码还在内存里：假装停用等于谎报执行权限已撤销。
     */
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const enable = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(enable.statusCode).toBe(200);

      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/disable', headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.enabled).toBe(false);
      expect(body.accountDisabled).toBe(true);
      expect(body.requiresRestart).toBe(true);
      /* 文案已中文化（面向使用者必须是中文），语义不变：撤销要重启 */
      expect(body.note).toContain('重启');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

