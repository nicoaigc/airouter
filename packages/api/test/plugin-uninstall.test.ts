/**
 * 卸载与启动授权求解的回归（REQ-10 / REQ-13 / REQ-14 / REQ-15 / REQ-21 / T02 / T03）。
 *
 * ── 为什么要单独一个文件 ──
 * `plugin-install.test.ts` 已经覆盖了"装"的路径。卸载的核心风险完全不同：
 * 它是**唯一能毁数据**的动作（递归删除），且它要在一个事务性的意义上
 * 同时改动四处状态（目录 / 账户 / 凭据 / 库行）。这四处任意一处漏掉，
 * 症状都是"界面说卸载了，实际还留着东西"—— 而留下的东西可能是
 * 一个仍能花额度的账户，或一份仍能被加载的代码。
 *
 * ── 启动求解单独测，因为它决定了"撤销是不是真的" ──
 * `resolveEnabledPluginIds` 的矩阵在 storage 包里已经逐条断言了；
 * 这里测的是**接线**：`buildApp` 是否真的按那个结果加载，以及回填
 * 是否发生在加载之后（拿磁盘清单的真实 version / permissions）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildApp } from '@airouter/api';
import { listSuppliers } from '@airouter/admin';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import {
  listPluginRegistry,
  setPluginCredential,
  upsertPluginRegistry,
} from '@airouter/storage';
import { createPluginFixture, ADMIN, type PluginFixture } from './plugin-fixture';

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

type App = Awaited<ReturnType<typeof buildApp>>;

async function appWith(over: Record<string, unknown> = {}): Promise<{
  app: App;
  runtimePlugins: ReturnType<typeof createRuntimePluginRegistry>;
  loginSessions: LoginSessionManager;
}> {
  const runtimePlugins = createRuntimePluginRegistry();
  const loginSessions = new LoginSessionManager();
  const app = await buildApp({
    logger: false,
    database: F.db,
    pluginDir: F.root(),
    /* 刻意不传 enabledRuntimePlugins：走生产路径的"求解"分支 */
    runtimePlugins,
    loginSessions,
    ...over,
  });
  return { app, runtimePlugins, loginSessions };
}

async function listBody(app: App): Promise<Array<Record<string, unknown>>> {
  const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
  return res.json().data as Array<Record<string, unknown>>;
}

describe('A. 启动求解：DB 覆盖 env（REQ-10）', () => {
  it('DB 有 enabled=true 时加载代码（env 不列也生效）', async () => {
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: 'x', enabledAt: new Date(),
    });

    const { app, runtimePlugins, loginSessions } = await appWith();
    try {
      expect(runtimePlugins.get('demo-runtime')?.plugin).not.toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('DB 明确 enabled=false 时**不加载**，即使 env 里还列着（撤销必须是真的）', async () => {
    /**
     * 这一条是整个需求里唯一的安全语义。若实现成并集，就会出现：
     * 界面停用 → 重启 → env 里那行让它又活了 → 而界面（读库）一直说已停用。
     * 使用者没有任何办法从界面上发现这件事。
     */
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: false, fingerprint: 'x', enabledAt: null,
    });

    const { app, runtimePlugins, loginSessions } = await appWith({
      runtimePluginEnvIds: ['demo-runtime'],
    });
    try {
      /* entry 在（磁盘上有），但代码没被 import */
      expect(runtimePlugins.get('demo-runtime')).not.toBeNull();
      expect(runtimePlugins.get('demo-runtime')?.plugin).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('DB 无行且 env 列了 → 加载并**回填**（拿磁盘清单的真实 version）', async () => {
    const { app, runtimePlugins, loginSessions } = await appWith({
      runtimePluginEnvIds: ['demo-runtime'],
    });
    try {
      expect(runtimePlugins.get('demo-runtime')?.plugin).not.toBeNull();

      const rows = await listPluginRegistry(F.db);
      const row = rows.find((r) => r.pluginId === 'demo-runtime');
      expect(row).toBeTruthy();
      expect(row!.enabled).toBe(true);
      /* 回填发生在加载之后：version 取自磁盘清单，不是猜的 */
      expect(row!.version).toBe('1.0.0');
      expect(row!.permissions).toMatchObject({ allowedOutboundHosts: ['demo.example.com'] });
      /* fingerprint = 入口 sha256 前 16 位，与运行时 pinnedSha256 同源 */
      const manifest = JSON.parse(
        await readFile(join(F.root(), 'runtime', 'demo-runtime', 'manifest.json'), 'utf8'),
      );
      expect(row!.fingerprint).toBe(String(manifest.runtime.sha256).slice(0, 16));
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('env 列了但磁盘没有目录 → 不写库（否则留下指向空目录的行）', async () => {
    const { app, loginSessions } = await appWith({
      runtimePluginEnvIds: ['not-on-disk'],
    });
    try {
      expect(await listPluginRegistry(F.db)).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('enabledRuntimePlugins 显式覆写时跳过求解（测试可控性的前提）', async () => {
    /**
     * 库里说 enabled=true，但测试传了空集合 —— 必须以覆写为准。
     * 否则每个只想验"加载 / 不加载"两态的测试都得先理解整套授权语义。
     */
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: 'x', enabledAt: new Date(),
    });

    const { app, runtimePlugins, loginSessions } = await appWith({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      expect(runtimePlugins.get('demo-runtime')?.plugin).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. 指纹校验（REQ-21）', () => {
  it('磁盘清单被外部改动后，列表标出 manifestModified', async () => {
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      /* 一个与磁盘不同的指纹：模拟"授权时审的是 A 版，之后被换成 B 版" */
      enabled: true, fingerprint: '0000000000000000', enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.manifestModified).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('指纹一致时不误报', async () => {
    const manifest = JSON.parse(
      await readFile(join(F.root(), 'runtime', 'demo-runtime', 'manifest.json'), 'utf8'),
    );
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: String(manifest.runtime.sha256).slice(0, 16), enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.manifestModified).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 六个状态标签各有来源（PRD §3.1）', () => {
  it('授权 + 未加载 → awaiting_restart，且 meta.restartPending 计数正确', async () => {
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: 'x', enabledAt: new Date(),
    });

    /* 传空集合 = 授权了但代码没加载（未重启） */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (res.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === 'demo-runtime')!;
      expect(rt.state).toBe('awaiting_restart');
      expect(rt.authorized).toBe(true);
      expect(rt.codeLoaded).toBe(false);
      /* REQ-12 的横幅口径由后端算，前端不自己过滤 */
      expect(res.json().meta.restartPending).toBe(1);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('授权 + 已加载 + 无凭据 → loaded_no_credential（不是"已启用"）', async () => {
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: 'x', enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.state).toBe('loaded_no_credential');
      expect(rt.credentialsPresent).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('有凭据 → ready', async () => {
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: 'x', enabledAt: new Date(),
    });
    await setPluginCredential(F.db, {
      pluginId: 'demo-runtime', provider: 'demo',
      accessToken: 'tok', refreshToken: 'r', expiresAt: Date.now() + 60_000, accountId: null,
    });

    const { app, loginSessions } = await appWith();
    try {
      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.state).toBe('ready');
      expect(rt.credentialsPresent).toBe(true);
      /* 列表可以显示"有凭据"，但**绝不**能出现 token 本身 */
      const body = JSON.stringify(await listBody(app));
      expect(body).not.toContain('tok');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未授权 + 未加载 → installed_disabled', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.state).toBe('installed_disabled');
      expect(rt.authorized).toBe(false);
      expect(rt.present).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('授权了但哈希不符 → load_failed（不是"未启用"）', async () => {
    /**
     * 这两个状态的下一步动作完全不同：加载失败要去修代码/哈希，
     * 未启用要去点启用 —— 而点启用对坏掉的代码毫无作用。
     */
    const dir = join(F.root(), 'runtime', 'demo-runtime');
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
    /* 改文件内容但不动清单 → 闸门②必然失败 */
    await writeFile(join(dir, 'index.mjs'), `${'\n'}// tampered\n`, 'utf8');

    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: String(manifest.runtime.sha256).slice(0, 16), enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.state).toBe('load_failed');
      expect(String(rt.loadError)).toContain('sha256');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('停用后（授权撤了、代码还在）→ stopped_code_resident', async () => {
    /**
     * 这一条是本次**必须新增**的状态。原先页面只说"已停用"，
     * 而代码仍在进程里跑 —— 撤销执行权限需要重启。那是谎报。
     */
    await upsertPluginRegistry(F.db, {
      pluginId: 'demo-runtime', version: '1.0.0',
      permissions: { readablePaths: [], allowedOutboundHosts: ['demo.example.com'] },
      enabled: true, fingerprint: 'x', enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      /* 先确认它确实是已加载状态 */
      expect((await listBody(app)).find((p) => p.id === 'demo-runtime')!.state)
        .toBe('loaded_no_credential');

      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/disable', headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);

      const rt = (await listBody(app)).find((p) => p.id === 'demo-runtime')!;
      expect(rt.state).toBe('stopped_code_resident');
      /* 代码确实还在进程里 —— 这是"驻留"的事实依据 */
      expect(rt.codeLoaded).toBe(true);
      expect(rt.authorized).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 卸载后的绑定与账户语义（REQ-13 / REQ-15 / D-68）', () => {
  it('显式 removeAccounts=false 时保留账户与绑定（只停用），凭据照样清空', async () => {
    /**
     * 这条验的是"我要重装，别动我的路由配置"那一路。
     * D-68 之前这是**唯一**行为（强制保留）；现在它需要显式要求。
     */
    const { app, loginSessions } = await appWith();
    try {
      /* 启用（D-43 不再建号）+ 使用者自己建一个账户 */
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/accounts', headers: ADMIN,
        payload: { name: '卸载后应保留的账号' },
      });
      await setPluginCredential(F.db, {
        pluginId: 'demo-runtime', provider: 'demo',
        accessToken: 'going-away', refreshToken: 'r', expiresAt: null, accountId: null,
      });

      const res = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN,
        payload: { removeAccounts: false },
      });
      const r = res.json();
      expect(r.credentialsCleared).toBe(1);
      expect(r.removeAccounts).toBe(false);
      expect(r.accountsDisabled).toBe(1);
      expect(r.accountsRemoved).toBe(0);
      expect(r.bindingsUnchanged).toBe(true);

      /* 账户留存（status=disabled）：删账户会 cascade 掉使用者的绑定 */
      const acc = (await listSuppliers(F.db)).find((s) => s.providerType === 'plugin:demo-runtime');
      expect(acc).toBeTruthy();
      expect(acc?.status).toBe('disabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('卸载会清掉挂起的登录会话（否则凭据会被写回已卸载的插件）', async () => {
    /**
     * 前端可能在轮询一个 pending 会话。若不清掉，用户刚好在那一刻完成
     * 浏览器授权，凭据就会被写进一个已经卸载的插件名下 ——
     * 表现为"卸载了却出现了登录成功的账号"。
     */
    /**
     * 必须让代码真的加载：登录端点要求 `entry.plugin !== null`。
     * 走求解分支时库里还没有行 → 代码没加载 → `/auth/start` 会 404
     * （报的是"插件未加载"，与本用例要验的"会话是否被清掉"无关）。
     */
    const { app, loginSessions } = await appWith({
      enabledRuntimePlugins: new Set(['demo-runtime']),
    });
    try {
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      /* 发起一个 auto 型会话：callback 永不完成，会一直 pending */
      const start = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/auth/start', headers: ADMIN,
        payload: { provider: 'demo', methodIndex: 1, inputs: {} },
      });
      expect(start.statusCode).toBe(200);
      const sid = start.json().sessionId as string;

      const res = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN,
      });
      expect(res.json().sessionsDiscarded).toBeGreaterThanOrEqual(1);

      /* 会话已被清掉：轮询会拿到 404，而不是一个还能完成的对象 */
      const poll = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/plugins/demo-runtime/auth/sessions/${sid}`,
        headers: ADMIN,
      });
      expect(poll.statusCode).toBe(404);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('E. 停用/启用与库的一致性（REQ-11）', () => {
  it('启用写库：enabled=true + enabledAt 有值 + fingerprint 是入口哈希前 16 位', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);

      const row = (await listPluginRegistry(F.db)).find((r) => r.pluginId === 'demo-runtime')!;
      expect(row.enabled).toBe(true);
      expect(row.enabledAt).toBeInstanceOf(Date);
      expect(row.fingerprint).toHaveLength(16);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('停用写库：enabled=false 且 enabledAt 清空', async () => {
    const { app, loginSessions } = await appWith();
    try {
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/disable', headers: ADMIN,
      });

      const row = (await listPluginRegistry(F.db)).find((r) => r.pluginId === 'demo-runtime')!;
      expect(row.enabled).toBe(false);
      /* 不清空的话"何时授权"会指向一次已撤销的授权 */
      expect(row.enabledAt).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('立即生效后不再给出任何重启/环境变量指引', async () => {
    /**
     * 原先启用后要重启，所以响应里带 `RUNTIME_PLUGINS=<id>` 并标注"可选"。
     * D-38 之后主路径是热加载成功：既然已生效还让人去改环境变量，
     * 就是纯误导。重启指引只在热加载失败时出现（见 plugin-enable.test.ts）。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      const body = res.json();
      expect(body.enabled).toBe(true);
      expect(body.hotLoad).toBe('loaded');
      expect(body.requiredEnvOptional).toBeUndefined();
      expect(body.requiredEnv).toBeUndefined();
      expect(body.requiresRestart).toBeUndefined();
      /**
       * `note` 不再恒为 undefined —— 零账号时它会说明"还没有账号，去新增并选通道"
       * （D-43）。要守的是**不许出现重启/环境变量指引**，而不是"不许有任何提示"。
       */
      expect(body.note ?? '').not.toContain('重启');
      expect(body.note ?? '').not.toContain('RUNTIME_PLUGINS');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
