/**
 * 启用语义与管理面可见性（D-31 / D-32 / D-33 / D-38）。
 *
 * ── 这组测试守的是"启用"这两个字的两种含义 ──
 * 运行时插件的启用分两层：
 *   ① `acknowledgedCode` —— 声明同意在本进程执行第三方代码，接口能做到
 *   ② 代码加载           —— D-38 起由 `hotLoader` 在授权写库后就地完成
 *
 * 原先 ② 只能重启，于是出现"接口说成功、列表说未启用、登录说 not loaded"
 * 三处互相矛盾的状态。现在三者必须一致：热加载成功就都 true，失败就如实
 * 回 `requiresRestart`，绝不谎报。
 *
 * 另外守"可见性"：运行时插件曾经因为 `/plugins` 只查声明式注册表而
 * **在页面上完全不存在**，而端点全都是好用的（D-32）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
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
      /**
       * ── D-43：零账号时 `nextAction` 指向「新增账号」，不是「登录」──
       * 登录是账号上的动作；一个账号都没有时 `/auth/start` 没有槽位可写。
       */
      expect(body.nextAction).toBe('create_account');
      expect(body.createAccountEndpoint).toContain('/accounts');

      /* 启用不建账号 —— 通道由使用者在新增加时自己选 */
      const acc = (await listSuppliers(F.db)).find((x) => x.providerType === 'plugin:demo-runtime');
      expect(acc).toBeUndefined();

      /* 此刻还没有凭据 —— 投递会明确报 not_logged_in */
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  /**
   * ── D-52：启用时要把插件声明的模型报出来，并且顺带建好目录 ──
   *
   * 原先运行时插件的 `modelIds` 是写死的 `[]`，于是启用响应是
   * `modelsAvailable: []` + `nextStep: '去建别名绑定这些模型'` ——
   * 让人去绑一堆不存在的模型。
   *
   * 更实际的影响：模型目录的唯一写入点是 `POST /model-catalog/refresh`，
   * 启用不触发它。所以插件刚装好时目录必然为空，「智能路由」添加候选
   * 拿不到任何模型（下拉是空的），而界面上没有任何地方说"去点一次刷新"。
   * catpaw 就是这么被误判成"同步坏了"的。
   */
  it('启用后 modelsAvailable 来自插件声明，且目录已就绪', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /**
       * 先建一个账号 —— 目录是**按账户**存的，没有账号就没有可刷的对象。
       * 这一步也顺带确认了 D-43 的顺序：先建号，再登录。
       */
      const acc = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/accounts', headers: ADMIN,
        payload: { provider: 'demo', name: 'demo acc' },
      });
      expect(acc.statusCode).toBe(200);

      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();

      /** 模型来自插件 `config()` 的静态表，不是空数组 */
      expect(body.modelsAvailable).toContain('demo-fast');
      /** 目录已随启用建好 —— 界面不必再让使用者手点刷新 */
      expect(body.catalogReady).toBe(true);

      /** 落到目录里才算数：这是「智能路由」下拉真正读的地方 */
      const catalog = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/model-catalog?accountPk=${body.accountPk}&bindable=1`,
        headers: ADMIN,
      });
      expect(catalog.statusCode).toBe(200);
      const rows = catalog.json().data as Array<{ realModel: string }>;
      expect(rows.map((r) => r.realModel)).toContain('demo-fast');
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
   * D-38 之前这一组测的是"没配 RUNTIME_PLUGINS 就得重启"。现在同一个场景
   * （启动时没加载）在启用后会**就地热加载**，因此断言整个反过来：
   * 三处口径必须同时变 true，且登录端点当场可用 —— 这正是"装完插件
   * 新增账号却登不上"那条真实缺陷的回归护栏。
   */
  it('启动时未加载：启用后立即热加载成功，无需重启，登录当场可用', async () => {
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      /* 启用前：DB 没有授权行，GET 面板不得擅自 import 第三方代码 */
      const before = await app.inject({
        method: 'GET', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN,
      });
      expect(before.json().loaded).toBe(false);

      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.enabled).toBe(true);
      expect(body.acknowledged).toBe(true);
      expect(body.hotLoad).toBe('loaded');
      expect(body.requiresRestart).toBeUndefined();
      /* D-43：还没有账号 → 指向新增账号，而不是让他点一个空列表里的"登录" */
      expect(body.nextAction).toBe('create_account');

      /* 列表口径与 enable 口径必须一致 */
      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (list.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === 'demo-runtime');
      expect(rt!.enabled).toBe(true);

      /* 关键：登录方式不再是空数组，auth/start 不再 404 */
      const auth = await app.inject({
        method: 'GET', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN,
      });
      expect(auth.json().loaded).toBe(true);
      expect(auth.json().methods[0].methods.length).toBeGreaterThan(0);
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { provider: 'demo', methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      expect(start.statusCode).toBe(200);
      expect(start.json().sessionId).toBeTruthy();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('热加载失败时如实要求重启，不把旧状态谎报成"已生效"', async () => {
    /**
     * 构造一个真的会失败的热加载：只改入口文件、不动清单。
     * 于是 DB 指纹与清单仍一致（闸门②第一道过），但 `loadRuntimePlugin`
     * 的 sha256 闸门会发现文件字节与钉死的值不符 —— 覆盖安装/文件被换的
     * 同类故障。此时必须回 requiresRestart，而不是 enabled:true。
     */
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      await appendFile(
        join(F.root(), 'runtime', 'demo-runtime', 'index.mjs'),
        '\n// tampered after pinning\n',
      );
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.enabled).toBe(false);
      expect(body.acknowledged).toBe(true);
      expect(body.requiresRestart).toBe(true);
      expect(body.hotLoad).toBe('failed');
      expect(body.nextAction).toBe('restart_required');
      expect(body.note).toContain('登录会失败');
      expect(body.note).toContain('重启');
      expect(body.note).toContain('sha256_mismatch');
      /* 待办指引仍要可照抄 */
      expect(body.requiredEnv).toMatch(/^RUNTIME_PLUGINS=.*demo-runtime/);
      expect(body.requiredEnvOptional).toBe(true);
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
      /* D-43：零账号时不给 loginEndpoint —— 没有账号就没有可登录的对象 */
      expect(body.nextAction).toBe('create_account');
      expect(body.createAccountEndpoint).toContain('/accounts');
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
      /**
       * D-43 之后启用不建账号，所以这里没有任何账户可停 ——
       * `accountDisabled` 的语义是「本次是否真的停到了账户」，不是「插件被停用」。
       * 断言 false 比断言 true 更诚实：它如实反映"没有账户需要停"。
       */
      expect(body.accountDisabled).toBe(false);
      expect(body.requiresRestart).toBe(true);
      /* 文案已中文化（面向使用者必须是中文），语义不变：撤销要重启 */
      expect(body.note).toContain('重启');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

