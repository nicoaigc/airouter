/**
 * 四维状态机 + 授权求解语义的**独立验证**。
 *
 * ── 为什么必须逐格验证，而不是"六条各测一次" ──
 * 状态是四个正交维度的**笛卡尔积**（磁盘 / 授权 / 进程 / 凭据），共 16 格，
 * PRD 只给了 6 个标签。也就是说有 10 格是"映射到某个已有标签"的推导 ——
 * 而推导错误的表现恰好是**界面说了句人话，但是错的话**：
 *   · "已停止"（代码还在跑）→ 使用者以为撤销完成，实际要重启
 *   · "加载失败"（其实是没启用）→ 使用者去修代码，而该做的是点启用
 *
 * 这些都不会让接口报错，只会在某个人信任界面时变成事故。所以这里
 * 按维度的**组合**跑，而不是按标签跑。
 *
 * ── 第二组：DB 覆盖 env ──
 * 这是本需求里唯一的安全语义。`plugin-registry-repo.test.ts` 已经逐条测了
 * 求解函数本身（纯函数层），这里测的是**接线**：`buildApp` 是否真的按结果
 * 加载。两者都要有 —— 函数对了但接错线，界面上一样是"停用了还在跑"。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { join } from 'node:path';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildApp } from '@airouter/api';
import { listSuppliers } from '@airouter/admin';
import {
  createRuntimePluginRegistry,
  LoginSessionManager,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import {
  listPluginRegistry,
  setPluginCredential,
  upsertPluginRegistry,
  type Database,
} from '@airouter/storage';
import { createPluginFixture, ADMIN, DEMO_PLUGIN_ID, type PluginFixture } from './plugin-fixture';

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

const PERMS = {
  readablePaths: [],
  allowedOutboundHosts: ['demo.example.com'],
  mayDecryptSecrets: false,
  mayReadSystemCredentials: false,
};

async function authorize(enabled: boolean, fingerprint = 'abcdef0123456789'): Promise<void> {
  await upsertPluginRegistry(F.db, {
    pluginId: DEMO_PLUGIN_ID,
    version: '1.0.0',
    permissions: PERMS,
    enabled,
    fingerprint,
    enabledAt: enabled ? new Date() : null,
  });
}

/** 磁盘上那份清单的真实入口哈希前 16 位 */
async function diskFingerprint(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(join(F.root(), 'runtime', DEMO_PLUGIN_ID, 'manifest.json'), 'utf8'),
  );
  return String(manifest.runtime.sha256).slice(0, 16);
}

async function appWith(over: Record<string, unknown> = {}): Promise<{
  app: Awaited<ReturnType<typeof buildApp>>;
  runtimePlugins: RuntimePluginRegistry;
  loginSessions: LoginSessionManager;
}> {
  const runtimePlugins = createRuntimePluginRegistry();
  const loginSessions = new LoginSessionManager();
  const app = await buildApp({
    logger: false,
    database: F.db as Database,
    pluginDir: F.root(),
    runtimePlugins,
    loginSessions,
    ...over,
  });
  return { app, runtimePlugins, loginSessions };
}

interface CardShape {
  id: string;
  state: string;
  present: boolean;
  authorized: boolean;
  codeLoaded: boolean;
  codeResident: boolean;
  credentialsPresent: boolean;
  manifestModified: boolean;
  loadError: string | null;
  pinnedSha256: string | null;
}

async function card(
  app: Awaited<ReturnType<typeof buildApp>>,
  id = DEMO_PLUGIN_ID,
): Promise<CardShape> {
  const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
  const found = (res.json().data as CardShape[]).find((p) => p.id === id);
  expect(found, `列表里没有 ${id}`).toBeTruthy();
  return found!;
}

async function restartPending(app: Awaited<ReturnType<typeof buildApp>>): Promise<number> {
  const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
  return res.json().meta.restartPending as number;
}

describe('A. 六个标签逐格验证（PRD §3.1）', () => {
  it('未授权 + 未加载 → installed_disabled（只能由"没授权"走到这里）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const c = await card(app);
      expect(c.state).toBe('installed_disabled');
      expect(c.authorized).toBe(false);
      expect(c.codeLoaded).toBe(false);
      expect(c.present).toBe(true);
      /* 未启用**也带 error**（给使用者看原因）—— 但它不能把状态推成 load_failed */
      expect(c.loadError).toBeTruthy();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('授权 + 未加载 → awaiting_restart，**绝不能**是 load_failed（工程师声称修掉的缺陷）', async () => {
    /**
     * ── 这条是本次最该被证实的一条 ──
     * 注册表里 entry 的 `error` 非空（"not enabled…"），若实现用
     * "authorized && !codeLoaded && error 非空" 判加载失败，就会把这个
     * **最关键的待重启状态**显示成红色「加载失败」。而使用者这时该做的是重启，
     * 不是去修代码 —— 一个错误的红色标签会把正确动作挡掉。
     *
     * 修法是结构化的 `loadOutcome`，不是字符串前缀匹配（那是下一个人的坑）。
     */
    await authorize(true);
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const c = await card(app);
      expect(c.state).toBe('awaiting_restart');
      expect(c.authorized).toBe(true);
      expect(c.codeLoaded).toBe(false);
      /* 前提：error 确实非空，否则这条用例证明不了一件事 */
      expect(c.loadError).toBeTruthy();
      expect(await restartPending(app)).toBe(1);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('授权 + 已加载 + 无凭据 → loaded_no_credential（不是"可用"）', async () => {
    await authorize(true);
    const { app, loginSessions } = await appWith();
    try {
      const c = await card(app);
      expect(c.state).toBe('loaded_no_credential');
      expect(c.codeLoaded).toBe(true);
      expect(c.credentialsPresent).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('授权 + 已加载 + 有凭据 → ready', async () => {
    await authorize(true);
    await setPluginCredential(F.db, {
      pluginId: DEMO_PLUGIN_ID,
      provider: 'demo',
      accessToken: 'secret-token-value',
      refreshToken: 'r',
      expiresAt: Date.now() + 60_000,
      accountId: null,
    });
    const { app, loginSessions } = await appWith();
    try {
      const c = await card(app);
      expect(c.state).toBe('ready');

      /**
       * 列表可以显示"有凭据"，但**绝不能**出现 token 本身。
       * 用一个不会与字段名撞车的长串来断言：`tok` 这种短串会误命中
       * `accessToken` 之类的**键名**，那种断言是假绿。
       */
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      expect(res.body).not.toContain('secret-token-value');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未授权 + 已加载 → stopped_code_resident（"界面停用后代码还在跑"）', async () => {
    /**
     * 这一格是原先的**谎报点**：点停用后 DB 已 enabled=false，但代码还在进程里。
     * 页面只说"已停用"，而撤销执行权限其实要重启。
     */
    await authorize(true);
    const { app, loginSessions } = await appWith();
    try {
      expect((await card(app)).state).toBe('loaded_no_credential');

      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/disable`,
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);

      const c = await card(app);
      expect(c.state).toBe('stopped_code_resident');
      /* 代码确实还在 —— 这是"驻留"的事实依据，不是文案 */
      expect(c.codeLoaded).toBe(true);
      expect(c.authorized).toBe(false);

      /* 库确实写了 false：否则重启后代码会再次加载，"撤销"是假的 */
      const row = (await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID)!;
      expect(row.enabled).toBe(false);
      expect(row.enabledAt).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('加载失败（哈希不符）→ load_failed，且 loadError 指向 sha256', async () => {
    const dir = join(F.root(), 'runtime', DEMO_PLUGIN_ID);
    await writeFile(join(dir, 'index.mjs'), '// tampered\n', 'utf8');
    await authorize(true);
    const { app, loginSessions } = await appWith();
    try {
      const c = await card(app);
      expect(c.state).toBe('load_failed');
      expect(String(c.loadError)).toContain('sha256');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. 半装状态（磁盘 / 库 / 进程三者不同步）', () => {
  it('磁盘有、库无行 → installed_disabled 且 authorized=false（回填只在启动时发生）', async () => {
    /**
     * 这是"刚安装完、还没启用"的正常形态。它也说明：`present` 来自进程内
     * 注册表的 `uninstalledAt`，不是现场读盘 —— 两者不一致时以注册表为准
     * （同一次启动内不会漂移）。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const c = await card(app);
      expect(c.present).toBe(true);
      expect(c.authorized).toBe(false);
      expect(c.state).toBe('installed_disabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('库有行 enabled=true、磁盘没目录 → 重启后列表**整个消失**（半装态不可见）', async () => {
    /**
     * ── 这条钉住一个真实缺口，见 gaps 报告 ──
     * `GET /plugins` 的运行时条目来自 `runtimeRegistry.all()`，而注册表是从
     * 磁盘扫出来的。磁盘没有目录 → 没有 entry → 库里那行**永远不会被展示**。
     * 于是"库里有授权、磁盘没代码"这个事实在界面上不存在。
     *
     * 危害有限（代码不在，加载不出东西），但它是"删目录 + 写库"两步之间
     * 崩溃时留下的状态，而使用者无从发现、也无从清理。
     */
    await rm(join(F.root(), 'runtime', DEMO_PLUGIN_ID), { recursive: true, force: true });
    await authorize(true);

    const { app, loginSessions } = await appWith({ runtimePluginEnvIds: [DEMO_PLUGIN_ID] });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const ids = (res.json().data as CardShape[]).map((p) => p.id);
      expect(ids).not.toContain(DEMO_PLUGIN_ID);
      /* 但库里那行还在 —— 这正是缺口：磁盘上没有，库里有，界面不显示 */
      expect((await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID)?.enabled)
        .toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('manifestModified：库指纹与磁盘不一致时标出（REQ-21）', async () => {
    await authorize(true, '0000000000000000');
    const { app, loginSessions } = await appWith();
    try {
      expect((await card(app)).manifestModified).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('manifestModified 不误报：指纹取自磁盘真实值时是 false', async () => {
    await authorize(true, await diskFingerprint());
    const { app, loginSessions } = await appWith();
    try {
      expect((await card(app)).manifestModified).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 授权求解的接线：DB 覆盖 env，不是并集（REQ-10）', () => {
  it('DB enabled=false + env 列同一 id → **不加载**（撤销必须是真的）', async () => {
    /**
     * 这是整个需求里唯一的安全语义。若实现成并集，事故链是：
     * 界面停用 → 重启 → env 那份残留让它又活 → 界面一直说已停用。
     * 使用者没有任何办法从界面上发现这件事。
     */
    await authorize(false);
    const { app, runtimePlugins, loginSessions } = await appWith({
      runtimePluginEnvIds: [DEMO_PLUGIN_ID],
    });
    try {
      const entry = runtimePlugins.get(DEMO_PLUGIN_ID);
      expect(entry, 'entry 应该存在（磁盘上有）').not.toBeNull();
      /* 关键：代码没有被 import */
      expect(entry?.plugin).toBeNull();
      expect(entry?.loadOutcome).toBe('skipped_not_enabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('DB enabled=true + env 空 → 加载（env 不再是必需品）', async () => {
    await authorize(true);
    const { app, runtimePlugins, loginSessions } = await appWith({ runtimePluginEnvIds: [] });
    try {
      expect(runtimePlugins.get(DEMO_PLUGIN_ID)?.plugin).not.toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('DB 无行 + env 列了 + 磁盘有 → 加载并回填（value 取自磁盘清单，不是猜的）', async () => {
    const { app, runtimePlugins, loginSessions } = await appWith({
      runtimePluginEnvIds: [DEMO_PLUGIN_ID],
    });
    try {
      expect(runtimePlugins.get(DEMO_PLUGIN_ID)?.plugin).not.toBeNull();

      const row = (await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID);
      expect(row).toBeTruthy();
      expect(row!.enabled).toBe(true);
      expect(row!.enabledAt).toBeInstanceOf(Date);
      /* 回填在加载**之后**：version / permissions / fingerprint 都来自磁盘 */
      expect(row!.version).toBe('1.0.0');
      expect(row!.permissions).toMatchObject({ allowedOutboundHosts: ['demo.example.com'] });
      expect(row!.fingerprint).toBe(await diskFingerprint());
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('env 列了但磁盘没目录 → **不写库**（否则留下指向空目录的行）', async () => {
    const { app, loginSessions } = await appWith({ runtimePluginEnvIds: ['not-on-disk-at-all'] });
    try {
      expect(await listPluginRegistry(F.db)).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('env 列了但磁盘清单损坏 → 也不写库（加载失败不等于可回填）', async () => {
    /**
     * 回填只对**确实加载出 entry** 的 id 做。清单坏掉时 entry 是 `failed`，
     * 写库会让下次启动"库里说有、加载失败"，而报错只说 manifest 读不到。
     */
    await writeFile(
      join(F.root(), 'runtime', DEMO_PLUGIN_ID, 'manifest.json'),
      '{ 这不是 JSON',
      'utf8',
    );
    const { app, loginSessions } = await appWith({ runtimePluginEnvIds: [DEMO_PLUGIN_ID] });
    try {
      expect(await listPluginRegistry(F.db)).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('enabledRuntimePlugins 显式覆写时跳过求解（测试可控性的前提）', async () => {
    await authorize(true);
    const { app, runtimePlugins, loginSessions } = await appWith({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      expect(runtimePlugins.get(DEMO_PLUGIN_ID)?.plugin).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 启用 / 停用的写库对称性（REQ-11）', () => {
  it('启用写库：enabled=true + enabledAt 有值 + fingerprint 是入口哈希前 16 位', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/enable`,
        headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);

      const row = (await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID)!;
      expect(row.enabled).toBe(true);
      expect(row.enabledAt).toBeInstanceOf(Date);
      expect(row.fingerprint).toHaveLength(16);
      /* 与运行时钉的值同源（REQ-21 才能直接前缀比对） */
      expect(row.fingerprint).toBe(await diskFingerprint());
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('运行时插件缺 acknowledgedCode → 400（闸门③不能被跳过）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/enable`,
        headers: ADMIN,
        payload: { acknowledgedPaths: [] },
      });
      expect(res.statusCode).toBe(400);
      /* 被拒时**不能**留下授权行 */
      expect((await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID))
        .toBeUndefined();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('启用后立即热加载 → enabled=true，不再要求重启（D-38）', async () => {
    /**
     * D-38 之前这个场景（启动时没配加载集合）必然停在「待重启」。
     * 现在启用端点写完授权就地把代码加载进进程，三处口径必须同时变 true；
     * `requiresRestart` 分支改由 plugin-enable.test.ts 的"热加载失败"用例守。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/enable`,
        headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      /* enabled 的语义 = 代码是否在进程里（不是"接口调成功了"） */
      expect(body.enabled).toBe(true);
      expect(body.acknowledged).toBe(true);
      expect(body.hotLoad).toBe('loaded');
      expect(body.requiresRestart).toBeUndefined();
      /* D-43：零账号 → 指向新增账号；有了账号才会是 login_required */
      expect(body.nextAction).toBe('create_account');
      /* 已生效就不该再把人引向环境变量 */
      expect(body.requiredEnv).toBeUndefined();
      expect(body.requiredEnvOptional).toBeUndefined();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('启用不建账号，但用户新建的账号必须带 plugin_provider 且 active（D-43）', async () => {
    /**
     * ── 断言换了一侧，守的东西没变 ──
     * D-43 之后启用**不再**替使用者建账号：一个声明了「国内 + 国际」的插件
     * 若自动建两条，其中一条必然是他不用的。容器由他自己创建、通道由他自己选。
     *
     * 但"账号必须能进选路"这条仍然成立，只是验证点从"启用后"移到"新建后"：
     * 缺 `plugin_provider` 就退化成普通账户（拿占位 token 直连 host → 401），
     * 缺 active Key 则进不了候选展开。
     */
    const { app, loginSessions } = await appWith();
    try {
      await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/enable`,
        headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      /* 启用本身不产生账号 */
      expect((await listSuppliers(F.db)).filter(
        (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
      )).toHaveLength(0);

      /* 用户自己建一个 */
      const created = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/accounts`,
        headers: ADMIN,
        payload: { name: '我的账号' },
      });
      expect(created.statusCode).toBe(200);

      const acc = (await listSuppliers(F.db)).find(
        (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
      );
      expect(acc).toBeTruthy();
      expect(acc?.status).toBe('active');
      /* 数据面靠这一列决定走插件 fetch；缺了就退化成普通账户 */
      expect(acc?.pluginProvider).toBe('demo');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('E. 文案铁律（PRD §3.2）：不许出现"安装成功/已生效/点击即可使用"', () => {
  /**
   * 这些词不是风格问题：它们会让使用者以为"现在就能用了"，
   * 而代码要重启才进进程。一条文案能造成一次误判。
   */
  const FORBIDDEN = ['安装成功', '已生效', '点击即可使用', '立即生效'];

  it('install 响应与 preview 响应都不含禁用措辞', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = `
export const PhraseAuthPlugin = () => ({});
void 'https://phrase.example.com';
`;
      const b64 = Buffer.from(src, 'utf8').toString('base64');
      const sha = createHash('sha256').update(Buffer.from(src, 'utf8')).digest('hex');

      const pv = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'phrase.mjs', contentBase64: b64 },
      });
      const ins = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'phrase.mjs', contentBase64: b64, id: 'phrase', sha256: sha },
      });

      for (const body of [pv.body, ins.body]) {
        for (const word of FORBIDDEN) expect(body).not.toContain(word);
      }
      /* 正面要求：D-38 后必须说清"启用即就地加载、无需重启"，而不是继续骗人重启 */
      expect(ins.json().message).toContain('启用会就地加载代码');
      expect(ins.json().message).toContain('无需重启服务');
      expect(ins.json().requiresRestart).toBe(true);
      expect(ins.json().nextAction).toBe('enable');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
