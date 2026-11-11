/**
 * 运行时插件登录端点（D-31）。
 *
 * 这组测试用**真实的可执行插件**（写进临时目录的 `index.mjs`），
 * 而不是打桩 —— 因为这一段的价值恰恰在"跨进程边界调插件"：
 * `authorize` 抛错、`callback` 挂起、`auth.set` 回写，都是真实插件会做的事，
 * 桩掉就只剩"我自己写的 mock 按我自己写的约定工作"。
 */
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  getPluginCredential,
  listAllPluginCredentials,
  setAccountPluginProvider,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));
const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

let handle: DatabaseHandle;
let db: Database;
let pluginRoot = '';

/**
 * 一个最小但**真实**的 magpie 风格插件。
 *
 * 它刻意复刻 AutoClaw 的两条关键行为：
 *  1. `authorize` 用 **throw** 表达输入错误（而不是返回 {type:'failed'}）
 *  2. `loader` 在拿不到 `type:'oauth'` 的凭据时返回 `{}`
 * 这两条都是"我们这边写错就静默失效"的地方，必须真的跑一遍。
 */
const PLUGIN_SOURCE = `
export const DemoAuthPlugin = async ({ client }, options) => ({
  config: async (cfg) => {
    cfg.provider ??= {};
    cfg.provider.demo ??= { name: 'Demo', api: 'https://demo.example.com', models: { 'demo-fast': {} } };
  },
  auth: {
    provider: 'demo',
    methods: [
      {
        type: 'oauth',
        label: 'Demo 手机验证码',
        async authorize(inputs) {
          const phone = String(inputs?.phone ?? '').trim();
          if (!/^1\\d{10}$/.test(phone)) throw new Error('请输入 11 位手机号（不带 +86）');
          return {
            url: '',
            instructions: '验证码已发送到 ' + phone.slice(0,3) + '****' + phone.slice(-4),
            method: 'code',
            async callback(code) {
              if (String(code) !== '888888') return { type: 'failed', error: '验证码错误' };
              const auth = { type: 'oauth', access: 'access-token-demo', refresh: 'refresh-token-demo',
                             expires: Date.now() + 3600_000, accountId: '138****8000', device_id: 'dev-xyz' };
              // 模拟插件把凭据回写（真实插件会调 client.auth.set）
              await client.auth.set('demo', auth);
              return { type: 'success', ...auth };
            },
          };
        },
        prompts: [{ type: 'text', key: 'phone', message: '手机号' }],
      },
      {
        type: 'oauth',
        label: 'Demo 网页登录（永不完成）',
        async authorize() {
          return {
            url: 'http://127.0.0.1:19999/oauth',
            method: 'auto',
            callback: () => new Promise(() => {}),
          };
        },
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth();
      // 关键：只认 type==='oauth'，否则返回空（AutoClaw 就是这样）
      if (auth?.type !== 'oauth' || !auth.access) return {};
      return {
        baseURL: 'https://demo.example.com',
        async fetch(input, init) {
          return new Response(JSON.stringify({ echoedAuth: auth.access }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        },
      };
    },
  },
});
`;

async function writePlugin(root: string, id = 'demo-runtime'): Promise<void> {
  const dir = join(root, 'runtime', id);
  await mkdir(dir, { recursive: true });
  const entry = join(dir, 'index.mjs');
  await writeFile(entry, PLUGIN_SOURCE, 'utf8');

  /* 清单里必须有入口哈希 —— 闸门②要求"你同意的是哪份代码"被钉死 */
  const { createHash } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const sha = createHash('sha256').update(await readFile(entry)).digest('hex');

  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id,
    version: '1.0.0',
    protocols: ['openai_chat'],
    permissions: {
      readablePaths: [],
      allowedOutboundHosts: ['demo.example.com'],
      mayDecryptSecrets: false,
      mayReadSystemCredentials: false,
    },
    runtime: {
      kind: 'esm',
      entry: 'index.mjs',
      sha256: sha.slice(0, 16),
      providers: ['demo'],
      loginHints: ['手机验证码'],
    },
  }, null, 2), 'utf8');
}

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

afterAll(async () => {
  await handle.close();
  if (pluginRoot) await rm(pluginRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  await truncateAllTables(db);
  if (pluginRoot) await rm(pluginRoot, { recursive: true, force: true });
  pluginRoot = await mkdtemp(join(tmpdir(), 'airouter-rt-'));
  await writePlugin(pluginRoot);
});

/** 起一个装了运行时插件的 app */
async function appWithPlugin(over: Record<string, unknown> = {}) {
  const runtimePlugins = createRuntimePluginRegistry();
  const loginSessions = new LoginSessionManager();
  const app = await buildApp({
    logger: false,
    database: db,
    pluginDir: pluginRoot,
    /** 声明已启用，否则加载器连 import 都不做（D-31 的"装了≠启用"） */
    enabledRuntimePlugins: new Set(['demo-runtime']),
    runtimePlugins,
    loginSessions,
    ...over,
  });
  return { app, runtimePlugins, loginSessions };
}

describe('A. 登录方式与状态', () => {
  it('返回插件声明的 provider 与登录方式', async () => {
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin({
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
      const cred = await getPluginCredential(db, 'demo-runtime', 'demo');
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
    const { app, loginSessions } = await appWithPlugin();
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
      expect(await getPluginCredential(db, 'demo-runtime', 'demo')).toBeNull();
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
      expect(await getPluginCredential(db, 'demo-runtime', 'demo')).not.toBeNull();

      const out = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime/auth', headers: ADMIN,
      });
      expect(out.statusCode).toBe(200);
      expect(out.json().cleared).toBe(1);
      expect(await getPluginCredential(db, 'demo-runtime', 'demo')).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('凭据总览不含任何 token 明文', async () => {
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
      const { listSuppliers } = await import('@airouter/admin');
      const acc = (await listSuppliers(db)).find((x) => x.providerType === 'plugin:demo-runtime');
      expect(acc).toBeTruthy();
      expect(acc!.pluginProvider).toBe('demo');

      /* 此刻还没有凭据 —— 投递会明确报 not_logged_in */
      expect(await getPluginCredential(db, 'demo-runtime', 'demo')).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('缺少 acknowledgedCode 时拒绝启用（闸门③）', async () => {
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin({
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
    const { app, loginSessions } = await appWithPlugin();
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
    const { app, loginSessions } = await appWithPlugin();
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
      expect(body.note).toContain('restart');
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
    const { app, loginSessions } = await appWithPlugin();
    try {
      const { createSupplier, createRouteAlias, addBinding, createClientKey, addExternalKey } =
        await import('@airouter/admin');
      const supplier = await createSupplier(db, {
        name: 'plugin:demo-runtime',
        providerType: 'plugin:demo-runtime',
        openaiBaseUrl: 'https://demo.example.com',
      });
      /**
       * 账户上的 pluginProvider 是**显式**的：一个插件包可能声明多个
       * provider（国内版/国际版是两个账号），从 id 猜会发错通道。
       */
      await setAccountPluginProvider(db, supplier.accountPk, 'demo');
      await addExternalKey(db, supplier.accountPk, 'placeholder', 'plugin credential');
      const clientKey = await createClientKey(db, { name: 'c' });
      await createRouteAlias(db, { alias: 'rt' });
      await addBinding(db, 'rt', { accountPk: supplier.accountPk, realModel: 'demo-fast', priority: 10 });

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
    const { app, loginSessions } = await appWithPlugin();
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
      const supplier = await createSupplier(db, {
        name: 'plugin:demo-runtime',
        providerType: 'plugin:demo-runtime',
        openaiBaseUrl: 'https://demo.example.com',
      });
      await setAccountPluginProvider(db, supplier.accountPk, 'demo');
      await addExternalKey(db, supplier.accountPk, 'placeholder', 'plugin credential');
      const clientKey = await createClientKey(db, { name: 'c' });
      await createRouteAlias(db, { alias: 'rt2' });
      await addBinding(db, 'rt2', { accountPk: supplier.accountPk, realModel: 'demo-fast', priority: 10 });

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
    const { app, loginSessions } = await appWithPlugin();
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
      expect((await listAllPluginCredentials(db))[0]!.expired).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
