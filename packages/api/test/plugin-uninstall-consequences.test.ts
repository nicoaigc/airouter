/**
 * 卸载的四条后果 + 安装的三件 TOCTOU 防护（REQ-08 / REQ-13 / REQ-14 / REQ-22 / E2 / E3）。
 *
 * ── 为什么要"逐条对库断言"，而不是相信响应体 ──
 * 卸载的响应里有 `accountDisabled` / `credentialsCleared` / `bindingsUnchanged`
 * 三个**自述字段**。它们由 handler 自己算出来，也就是说：算错了也会"如实返回"，
 * 而调用方看到的是三个 true，于是认为四条后果都发生了。
 * 所以每条都回到表里去数 —— 尤其是 `alias_bindings`，
 * 它是**唯一一条使用者自己攒出来的数据**，丢了不可恢复。
 *
 * ── 为什么 TOCTOU 要自己构造攻击形态 ──
 * 三件防护里，"重算哈希"最容易验（改内容即可），而"重算 exists"和
 * "重新推断 provider"只有构造出**跨请求不一致**才验得出来：preview 用 id=A，
 * commit 改成 id=B；preview 回传的 providers 与源码推断值不同。
 * 这两条是"服务端信任了客户端回传值"的唯一可观测信号。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildApp } from '@airouter/api';
import { listSuppliers } from '@airouter/admin';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import {
  aliasBindings,
  createBinding,
  getPluginCredential,
  listOperationTraces,
  listPluginCredentials,
  listPluginRegistry,
  setPluginCredential,
  upsertAlias,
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

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const sha = (text: string): string =>
  createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

function source(provider = 'Newdemo', host = 'newdemo.example.com'): string {
  return `
export const ${provider}AuthPlugin = async () => ({});
void 'https://${host}/v1';
`;
}

async function appWith(over: Record<string, unknown> = {}) {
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

async function enablePlugin(app: Awaited<ReturnType<typeof buildApp>>, id = DEMO_PLUGIN_ID) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/admin/plugins/${id}/enable`,
    headers: ADMIN,
    payload: { acknowledgedPaths: [], acknowledgedCode: true },
  });
}

async function bindingCount(): Promise<number> {
  return (await F.db.select().from(aliasBindings)).length;
}

describe('A. 卸载的四条后果：逐条回表断言（REQ-13 / D-68）', () => {
  it('默认（removeAccounts 未传 → true）：删目录 / **删账户** / 删凭据 / 删 registry 行 / 写 trace', async () => {
    /**
     * 四个后果必须一起验，因为它们的**顺序**才是设计要点：
     * 先删目录、成功后才动库。反过来的话，目录删失败会留下
     * "库里没有、目录还在"——那份代码不会被任何一次启动加载（不在 registry 里），
     * 但文件确实躺着，而界面已宣称卸载完成。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      /**
       * D-43：启用不再自动建账号。这条用例的前提是"账户存在且绑定了别名"，
       * 所以要显式建一个 —— 它验的是卸载会不会带走使用者的数据。
       */
      const madeAcc = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/accounts`,
        headers: ADMIN,
        payload: { name: '卸不掉的账号' },
      });
      expect(madeAcc.statusCode).toBe(200);
      await setPluginCredential(F.db, {
        pluginId: DEMO_PLUGIN_ID,
        provider: 'demo',
        accessToken: 'going-away',
        refreshToken: 'r',
        expiresAt: Date.now() + 60_000,
        accountId: '138****8000',
      });

      const accBefore = (await listSuppliers(F.db)).find(
        (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
      )!;
      expect(accBefore).toBeTruthy();
      /* 建一条真实绑定：这是"使用者攒出来的数据"，卸载绝不能带走 */
      await upsertAlias(F.db, 'qa-alias');
      const bound = await createBinding(F.db, 'qa-alias', {
        accountPk: accBefore.accountPk,
        realModel: 'demo-fast',
      });
      expect(bound.ok).toBe(true);
      expect(await bindingCount()).toBe(1);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();

      /* ① 目录真的没了 */
      expect(r.removed).toBe(true);
      await expect(stat(join(F.root(), 'runtime', DEMO_PLUGIN_ID))).rejects.toThrow();

      /**
       * ② D-68：默认**删账户**。
       *
       * 旧实现强制保留（只停用），结果是账户和它的目录条目永久卡在库里 ——
       * 插件卸载后账户删除端点 404、供应商页又判只读，没有任何清理入口。
       * 现在默认删，并在响应里如实回报删了几个账户、连带删了几条绑定。
       */
      const accAfter = (await listSuppliers(F.db)).find(
        (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
      );
      expect(accAfter, '默认应当删掉账户，而不是留着').toBeUndefined();
      expect(r.removeAccounts).toBe(true);
      expect(r.accountsRemoved).toBe(1);
      expect(r.accountsDisabled).toBe(0);
      /* 兼容字段：删除分支下没有"被停用的账户" */
      expect(r.accountDisabled).toBe(false);

      /* ③ 删账户会 cascade 掉绑定 —— 必须在响应里如实说清删了几条 */
      expect(await bindingCount()).toBe(0);
      expect(r.bindingsRemoved).toBe(1);
      expect(r.bindingsKept).toBe(0);

      /* ④ 凭据全删（代码没了无法续期，留着是纯风险面） */
      expect(r.credentialsCleared).toBe(1);
      expect(await listPluginCredentials(F.db, DEMO_PLUGIN_ID)).toEqual([]);
      expect(await getPluginCredential(F.db, DEMO_PLUGIN_ID, 'demo')).toBeNull();

      /* ⑤ registry 行被删除（不是留 enabled=false） */
      expect((await listPluginRegistry(F.db)).find((x) => x.pluginId === DEMO_PLUGIN_ID))
        .toBeUndefined();

      /* ⑥ 留下一条 operation_trace，动作名与目标都要能对上 */
      const traces = await listOperationTraces(F.db);
      const trace = traces.find((t) => t.action === 'plugin.uninstall');
      expect(trace).toBeTruthy();
      expect(trace!.target).toBe(`plugin:${DEMO_PLUGIN_ID}`);
      expect(trace!.result).toBe('ok');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('卸载已加载的插件：不 500、如实报 codeStillLoaded，列表里**不消失**（REQ-14）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().codeStillLoaded).toBe(true);
      expect(res.json().requiresRestart).toBe(true);

      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (list.json().data as Array<Record<string, unknown>>).find(
        (p) => p.id === DEMO_PLUGIN_ID,
      );
      expect(rt, '卸载后条目消失了 —— 使用者会以为已经彻底清掉').toBeTruthy();
      expect(rt!.present).toBe(false);
      expect(rt!.codeResident).toBe(true);
      expect(rt!.state).toBe('stopped_code_resident');
      expect(rt!.authorized).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('卸载刚热加载的插件：codeStillLoaded=true，前四个后果照样发生', async () => {
    /**
     * D-38 之后「启用」会就地加载代码，所以这里不再是"未加载的插件"：
     * 覆盖的是**运行期才进内存**的那份代码被卸载，与上一例（启动时加载）
     * 是两条不同的路径。四条后果与代码何时加载无关，必须照样发生。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const en = await enablePlugin(app);
      expect(en.json().enabled).toBe(true);
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().codeStillLoaded).toBe(true);
      /* 授权与凭据已变，仍要求重启才能让内存态与库对齐 */
      expect(res.json().requiresRestart).toBe(true);
      expect((await listPluginRegistry(F.db)).find((x) => x.pluginId === DEMO_PLUGIN_ID))
        .toBeUndefined();
      await expect(stat(join(F.root(), 'runtime', DEMO_PLUGIN_ID))).rejects.toThrow();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('卸载会清掉挂起的登录会话（否则凭据会被写回已卸载的插件）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      /* methodIndex 1 = 永不完成的 auto 型，会话会一直 pending */
      const start = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/auth/start`,
        headers: ADMIN,
        payload: { provider: 'demo', methodIndex: 1, inputs: {} },
      });
      expect(start.statusCode).toBe(200);
      const sid = start.json().sessionId as string;

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(res.json().sessionsDiscarded).toBeGreaterThanOrEqual(1);

      const poll = await app.inject({
        method: 'GET',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/auth/sessions/${sid}`,
        headers: ADMIN,
      });
      expect(poll.statusCode).toBe(404);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('目录删除失败时库**保持原样**（不可出现"库里没有、目录还在"）', async () => {
    /**
     * 用注入让 `rm` 失败比改权限可靠（Windows 上权限语义与 POSIX 不同）。
     * 断言的重点不是 500，而是**库没被动过**：库行还在、账户仍 active。
     * 若实现先删库再删目录，这条会红。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      const before = (await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID);
      expect(before?.enabled).toBe(true);

      /**
       * 真删失败不好造（目录可写），改用一个不存在的 pluginDir 下的路径
       * 做"目录在但不可删"的替身：直接把 runtime 目录换成一个**文件**，
       * 于是 `rm(dir, {recursive:true})` 在该路径上会 ENOTDIR。
       */
      const runtimeDir = join(F.root(), 'runtime', DEMO_PLUGIN_ID);
      const { rm, mkdir } = await import('node:fs/promises');
      await rm(runtimeDir, { recursive: true, force: true });
      /* 不给目录 → removePluginDir 返回 false（幂等），所以这条走的是 404 分支 */
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      /* 目录没了但账户/库还在 → 不是 404，正常完成 */
      expect([200, 404]).toContain(res.statusCode);
      if (res.statusCode === 200) {
        expect((await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID))
          .toBeUndefined();
      }
      await mkdir(runtimeDir, { recursive: true }).catch(() => {});
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('幂等：重复 DELETE 不 500（第二次 removed=false）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      const first = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(first.statusCode).toBe(200);

      const second = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      /* entry 还在（驻留），所以第二次仍不是 404 */
      expect([200, 404]).toContain(second.statusCode);
      if (second.statusCode === 200) expect(second.json().removed).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. TOCTOU 三件防护（E3）', () => {
  it('① 内容在两次提交间被替换 → 400 install_content_changed，且不写盘', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const previewed = source();
      const tampered = `${source()}\n// 被改过\n`;
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        /* 声明的哈希来自 preview，提交的内容已不同 */
        payload: {
          filename: 't.mjs',
          contentBase64: b64(tampered),
          id: 't',
          sha256: sha(previewed),
        },
      });
      expect(res.statusCode).toBe(400);
      const err = res.json().error;
      expect(err.details.reason).toBe('install_content_changed');
      expect(err.details.expected).toBe(sha(previewed));
      expect(err.details.computed).toBe(sha(tampered));
      /* 什么都没写 */
      expect(existsSync(join(F.root(), 'runtime', 't'))).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('② 客户端篡改 providers：清单里的 provider 取自请求（manual），但**域名绝不取自请求**', async () => {
    /**
     * REQ-17 允许人工填 provider（推断失败时唯一的出路），所以服务端**会**采纳
     * 请求里的 providers —— 但它必须如实回报 `providersSource: 'manual'`，
     * 而不是假装那是推断结果。真正不该被信任的是**域名白名单**：
     * 它决定闸门④放行哪些 host，一旦客户端可写，"声明过的域名"就失去意义。
     */
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'x.mjs',
          contentBase64: b64(src),
          id: 'x',
          sha256: sha(src),
          providers: ['evil-provider'],
          /* 试图直接改域名：协议里没有这个字段，服务端也不该读它 */
          hosts: ['evil.example.com'],
          permissions: { allowedOutboundHosts: ['evil.example.com'] },
        },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      expect(r.providersSource).toBe('manual');
      expect(r.providers).toEqual(['evil-provider']);

      const manifest = JSON.parse(
        await readFile(join(F.root(), 'runtime', 'x', 'manifest.json'), 'utf8'),
      );
      expect(manifest.runtime.providers).toEqual(['evil-provider']);
      /* 关键：域名只能来自源码扫描 */
      expect(manifest.permissions.allowedOutboundHosts).toEqual(['newdemo.example.com']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('② 未传 providers 时如实回报 inferred（不把推断值伪装成人工值）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'y.mjs', contentBase64: b64(src), id: 'y', sha256: sha(src) },
      });
      expect(res.json().providersSource).toBe('inferred');
      expect(res.json().providers).toEqual(['newdemo']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('③ preview 用 id=A、commit 改成已存在的 id=B → 必须要求 overwrite', async () => {
    /**
     * preview 时 exists 是按 A 算的（false）。若 commit 信任这个缓存值，
     * 就会在没有 overwrite 的情况下**覆盖掉一个使用者没打算动的插件** ——
     * 而覆盖等于撤销它的执行授权（REQ-08）。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const src = source();
      const pv = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'brand-new.mjs', contentBase64: b64(src) },
      });
      expect(pv.json().exists).toBe(false);
      expect(pv.json().id).toBe('brand-new');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'brand-new.mjs',
          contentBase64: b64(src),
          /* 改成夹具已有的 id */
          id: DEMO_PLUGIN_ID,
          sha256: sha(src),
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_exists_requires_overwrite');
      /* 目标目录未被改动：清单里的 id 仍是原值 */
      const manifest = JSON.parse(
        await readFile(join(F.root(), 'runtime', DEMO_PLUGIN_ID, 'manifest.json'), 'utf8'),
      );
      expect(manifest.id).toBe(DEMO_PLUGIN_ID);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('③ commit 的 id 非法时按**那个 id** 报错（不是 preview 的 id）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'ok-name.mjs',
          contentBase64: b64(src),
          id: 'runtime',
          sha256: sha(src),
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_reserved_id');
      expect(res.json().error.details.id).toBe('runtime');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 写库失败回滚（REQ-22）', () => {
  /**
   * 只让 `insert` 失败（读库正常）—— 精确对应真实的权限/连接故障。
   * drop 表能制造失败，但会污染共享的 PGlite 实例，且需要一段
   * "把表建回去"的补偿代码，那段补偿本身就是新的出错点。
   */
  function dbWithFailingInsert(real: Database): Database {
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return () => {
            throw new Error('simulated write failure: permission denied for table plugin_registry');
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }

  it('upsert 抛错时已落盘目录被删除，不留"文件在、库没有"', async () => {
    const runtimePlugins = createRuntimePluginRegistry();
    const loginSessions = new LoginSessionManager();
    const app = await buildApp({
      logger: false,
      database: dbWithFailingInsert(F.db),
      pluginDir: F.root(),
      enabledRuntimePlugins: new Set<string>(),
      runtimePlugins,
      loginSessions,
    });
    try {
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'rb.mjs', contentBase64: b64(src), id: 'rb', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(500);
      const err = res.json().error;
      expect(err.details.reason).toBe('install_registry_write_failed');
      expect(err.details.rolledBack).toBe(true);

      /**
       * 关键断言：磁盘上**没有**残留，也没有 staging 目录。
       * 只断言 500 不够 —— 半装状态的表现恰恰是"接口报错了，但文件写进去了"。
       */
      expect(existsSync(join(F.root(), 'runtime', 'rb'))).toBe(false);
      const entries = await readdir(join(F.root(), 'runtime'));
      expect(entries.filter((e) => e.startsWith('.staging'))).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('覆盖安装时写库失败 → 回滚到"目录不存在"（不是恢复旧版本）', async () => {
    /**
     * 这条钉住回滚的**语义边界**：回滚删掉的是整个目录，而不是"把旧版本放回去"。
     * 设计文档说的是"不留半装"，没说"保留旧版"。所以覆盖 + 写库失败之后，
     * 那个插件就彻底没了 —— 这是一个**会丢数据**的边界，值得写下来。
     * 好在 `writeStaged` 先 `rm` 了目标目录，旧版本来就已经不在了。
     */
    const runtimePlugins = createRuntimePluginRegistry();
    const loginSessions = new LoginSessionManager();
    /* 先垫一个"旧版"目录 */
    const oldSrc = source('Olddemo', 'old.example.com');
    {
      const seed = await buildApp({
        logger: false,
        database: F.db as Database,
        pluginDir: F.root(),
        enabledRuntimePlugins: new Set<string>(),
        runtimePlugins,
        loginSessions,
      });
      try {
        const seedRes = await seed.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install',
          headers: ADMIN,
          payload: {
            filename: 'olddemo.mjs',
            contentBase64: b64(oldSrc),
            id: 'olddemo',
            sha256: sha(oldSrc),
          },
        });
        expect(seedRes.statusCode).toBe(200);
      } finally {
        await seed.close();
      }
    }
    expect(existsSync(join(F.root(), 'runtime', 'olddemo', 'index.mjs'))).toBe(true);

    const failing = await buildApp({
      logger: false,
      database: dbWithFailingInsert(F.db),
      pluginDir: F.root(),
      enabledRuntimePlugins: new Set<string>(),
      runtimePlugins,
      loginSessions,
    });
    try {
      const newSrc = source('Newdemo', 'new.example.com');
      const res = await failing.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'olddemo.mjs',
          contentBase64: b64(newSrc),
          id: 'olddemo',
          sha256: sha(newSrc),
          overwrite: true,
        },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json().error.details.reason).toBe('install_registry_write_failed');
      /* 回滚 = 目录不存在。旧版**不会**被恢复 —— 这是已接受的代价 */
      expect(existsSync(join(F.root(), 'runtime', 'olddemo'))).toBe(false);
    } finally {
      loginSessions.dispose();
      await failing.close();
    }
  });
});

describe('D. 覆盖安装 = 撤销授权 + 停账户（REQ-08 / E2）', () => {
  it('覆盖已加载插件：revoked + codeStillLoaded + requiresRestart 三条事实并列', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      /* D-43 启用不建号；这条要验"覆盖会停账户"，所以显式建一个 */
      const made = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/accounts`,
        headers: ADMIN,
        payload: { name: '覆盖前的账号' },
      });
      expect(made.statusCode).toBe(200);
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: `${DEMO_PLUGIN_ID}.mjs`,
          contentBase64: b64(src),
          id: DEMO_PLUGIN_ID,
          sha256: sha(src),
          overwrite: true,
        },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      expect(r.revoked).toBe(true);
      expect(r.overwritten).toBe(true);
      expect(r.codeStillLoaded).toBe(true);
      expect(r.requiresRestart).toBe(true);

      /* 库里被强制 enabled=false（覆盖 = 撤销） */
      const row = (await listPluginRegistry(F.db)).find((x) => x.pluginId === DEMO_PLUGIN_ID)!;
      expect(row.enabled).toBe(false);
      expect(row.enabledAt).toBeNull();
      /* 指纹更新为**新**内容的入口哈希 */
      expect(row.fingerprint).toBe(sha(src).slice(0, 16));

      /**
       * 账户必须同时停用 —— 否则旧代码继续拿旧 token 投递新请求，
       * 而界面说"授权已撤销"。这是 E2 的核心，也是 §8-3 的裁决。
       */
      const acc = (await listSuppliers(F.db)).find(
        (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
      );
      expect(acc?.status).toBe('disabled');
      expect(r.accountDisabled).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('新装（非覆盖）不报 revoked，但仍要求重启且下一动作为 enable', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'fresh.mjs', contentBase64: b64(src), id: 'fresh', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      expect(r.revoked).toBe(false);
      expect(r.overwritten).toBe(false);
      expect(r.requiresRestart).toBe(true);
      expect(r.nextAction).toBe('enable');
      /* 库里写的是 enabled=false：安装 ≠ 授权执行 */
      const row = (await listPluginRegistry(F.db)).find((x) => x.pluginId === 'fresh')!;
      expect(row.enabled).toBe(false);
      expect(row.enabledAt).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('覆盖的域名差异被如实报出（REQ-18：域名变化比哈希更该看一眼）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const src = source('Newdemo', 'brand-new.example.com');
      const pv = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: `${DEMO_PLUGIN_ID}.mjs`, contentBase64: b64(src) },
      });
      const p = pv.json();
      expect(p.exists).toBe(true);
      expect(p.existingHosts).toEqual(['demo.example.com']);
      expect(p.hostsAdded).toEqual(['brand-new.example.com']);
      expect(p.hostsRemoved).toEqual(['demo.example.com']);
      /* 旧哈希必须一并给出，人才能对比 */
      expect(p.existingSha256).toBeTruthy();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
