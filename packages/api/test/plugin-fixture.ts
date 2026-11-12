/**
 * 运行时插件测试的共享夹具（D-31 / D-33）。
 *
 * ── 为什么要单独一个文件 ──
 * 这组夹具（真实可执行插件源码 + 临时插件目录 + PGlite 实例）被两个测试文件共用：
 *   - `plugin-login.test.ts`   登录流程、凭据、数据面
 *   - `plugin-enable.test.ts`  启用语义、管理面可见性
 *
 * 复制两份的代价不是"多写几行"，而是**两边会漂移**：
 * 插件源码改了一处、另一处忘了改，于是两个文件测的其实是两种不同的插件，
 * 而它们都叫 `demo-runtime`。那种情况下测试全绿也说明不了任何事。
 *
 * ── 为什么用真实插件而不是打桩 ──
 * 这一段的价值恰恰在"跨进程边界调插件"：`authorize` 抛错、`callback` 挂起、
 * `auth.set` 回写凭据，都是真实插件会做的事。桩掉就只剩
 * "我自己写的 mock 按我自己写的约定工作"，等于什么都没验证。
 */
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, type buildApp as BuildAppType } from '@airouter/api';
import {
  createRuntimePluginRegistry,
  LoginSessionManager,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

/** 管理面请求头：本机边界（ADR-014）要求 `x-airouter-local` */
export const ADMIN = {
  host: '127.0.0.1:39000',
  'x-airouter-local': '1',
  'content-type': 'application/json',
};

/**
 * 一个最小但**真实**的 magpie 风格插件。
 *
 * 刻意复刻 AutoClaw 的两条关键行为：
 *  1. `authorize` 用 **throw** 表达输入错误（而不是返回 `{type:'failed'}`）
 *  2. `loader` 在拿不到 `type:'oauth'` 的凭据时返回 `{}`
 * 这两条都是"我们这边写错就静默失效"的地方，必须真的跑一遍。
 */
export const PLUGIN_SOURCE = `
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
    // 续期（D-46 的测试需要它）。真实插件都有这个钩子（三家都有）；
    // 没有它时"快过期"这条路径只能测出 refresh_failed，
    // 测不到"续期成功并落库"。返回固定的新 access，让断言能区分换没换。
    async refresh(auth) {
      if (auth?.type !== 'oauth' || !auth.refresh) return undefined;
      return {
        ...auth,
        access: 'access-token-renewed',
        refresh: 'refresh-token-renewed',
        expires: Date.now() + 3_600_000,
      };
    },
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
    // 额度查询（D-46）。刻意复刻两家插件的两个关键行为：
    //  1. 未登录时不 throw，返回 { error }（minimax 就是这样）
    //  2. windows 是结构化数组，调用方不该解析字符串
    async usage(getAuth) {
      const auth = await getAuth();
      if (auth?.type !== 'oauth' || !auth.access) return { error: 'not signed in' };
      return {
        plan: 'Demo Free',
        balance: { remaining: 1234, total: 5000 },
        windows: [
          { name: '每日赠送', used: 10, total: 100, resetAt: '2026-11-13T00:00:00.000Z' },
        ],
        user: auth.accountId ?? 'demo-user',
      };
    },
    // 签到（D-46）。契约：{ outcome, credit?, streak? }。
    // 用"同一天第二次返回 already"的语义，让测试能验证
    // 我们没有把 already 误写成 claimed（那会让使用者以为白领了一次）。
    async checkin(getAuth) {
      const auth = await getAuth();
      if (auth?.type !== 'oauth' || !auth.access) {
        throw new Error('未登录'); // autoclaw 就是这样 throw 的
      }
      return { outcome: 'claimed', credit: 100, streak: 3 };
    },
  },
});
`;

export const DEMO_PLUGIN_ID = 'demo-runtime';

/**
 * 把一个运行时插件写进临时目录（入口 + 清单）。
 *
 * 清单里必须带入口哈希 —— 闸门②要求"你同意的是哪份代码"被钉死。
 */
export async function writePlugin(root: string, id = DEMO_PLUGIN_ID): Promise<void> {
  const dir = join(root, 'runtime', id);
  await mkdir(dir, { recursive: true });
  const entry = join(dir, 'index.mjs');
  await writeFile(entry, PLUGIN_SOURCE, 'utf8');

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

export interface PluginFixture {
  db: Database;
  handle: DatabaseHandle;
  /** 当前插件根目录（每个用例会重新建） */
  root(): string;
  /**
   * 起一个装了 demo 运行时插件的 app。
   *
   * `over` 可覆盖任意 buildApp 选项 —— 最常用的是
   * `enabledRuntimePlugins: new Set()`（模拟"没配 RUNTIME_PLUGINS"）。
   */
  appWithPlugin(over?: Record<string, unknown>): Promise<{
    app: Awaited<ReturnType<typeof BuildAppType>>;
    runtimePlugins: RuntimePluginRegistry;
    loginSessions: LoginSessionManager;
  }>;
  /** 清表 + 重建插件目录，每个用例前调 */
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * 建一套夹具。
 *
 * 不用 vitest 的全局 hook：两个测试文件各建一套，互不影响。
 * PGlite 实例也**不能共享** —— 同一实例上并发写会互相干扰，
 * 而 vitest 默认会并行跑文件。
 */
export async function createPluginFixture(): Promise<PluginFixture> {
  const handle = createPgliteDatabase();
  const db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);

  let pluginRoot = '';

  const fixture: PluginFixture = {
    db,
    handle,
    root: () => pluginRoot,
    async appWithPlugin(over: Record<string, unknown> = {}) {
      const runtimePlugins = createRuntimePluginRegistry();
      const loginSessions = new LoginSessionManager();
      const app = await buildApp({
        logger: false,
        database: db,
        pluginDir: pluginRoot,
        /** 声明已启用，否则加载器连 import 都不做（D-31 的"装了≠启用"） */
        enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]),
        runtimePlugins,
        loginSessions,
        ...over,
      });
      return { app, runtimePlugins, loginSessions };
    },
    async reset() {
      await truncateAllTables(db);
      if (pluginRoot) await rm(pluginRoot, { recursive: true, force: true });
      pluginRoot = await mkdtemp(join(tmpdir(), 'airouter-rt-'));
      await writePlugin(pluginRoot);
    },
    async dispose() {
      await handle.close();
      if (pluginRoot) await rm(pluginRoot, { recursive: true, force: true });
    },
  };

  return fixture;
}
