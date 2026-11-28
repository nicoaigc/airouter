/**
 * 卸载时的账户处置（D-68）。
 *
 * ── 为什么单独一个文件 ──
 * `plugin-uninstall-consequences.test.ts` 已经 734 行、贴着 800 行门禁，
 * 而它验的是"四条后果 + TOCTOU 三件防护"，是**安装/卸载本身的正确性**。
 * 这里验的是另一件事：**账户该怎么处置** —— 默认删、可选留、多账号全覆盖。
 * 拆开后两边都还能继续加用例。
 *
 * ── 为什么每条都要回表数 ──
 * 响应里的 `accountsRemoved` / `bindingsRemoved` 是 handler 自己算的，
 * 算错了也会"如实返回"。只有回到 accounts / alias_bindings 表里数，
 * 才能证明它真的删了 —— 尤其绑定是使用者自己攒出来的数据，丢了不可恢复。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import { listSuppliers } from '@airouter/admin';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import {
  aliasBindings,
  createBinding,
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

async function makeAccount(app: Awaited<ReturnType<typeof buildApp>>, name: string) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/accounts`,
    headers: ADMIN,
    payload: { name },
  });
}

async function pluginAccounts() {
  return (await listSuppliers(F.db)).filter(
    (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
  );
}

async function bindingCount(): Promise<number> {
  return (await F.db.select().from(aliasBindings)).length;
}

describe('卸载时的账户处置（D-68）', () => {
  it('removeAccounts=false：账户保留并停用、绑定不动（REQ-13 原始语义）', async () => {
    /**
     * 这是"我以后还要重装"的那条路。取消勾选后，卸载**只**停用账户 ——
     * 绑定必须一条不少，否则重装回来路由配置就白了。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      const madeAcc = await makeAccount(app, '要留着绑定的账号');
      expect(madeAcc.statusCode).toBe(200);

      const accBefore = (await pluginAccounts())[0]!;
      expect(accBefore).toBeTruthy();
      await upsertAlias(F.db, 'keep-alias');
      await createBinding(F.db, 'keep-alias', {
        accountPk: accBefore.accountPk,
        realModel: 'demo-fast',
      });
      expect(await bindingCount()).toBe(1);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
        payload: { removeAccounts: false },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();

      expect(r.removeAccounts).toBe(false);
      expect(r.accountsRemoved).toBe(0);
      expect(r.accountsDisabled).toBe(1);
      expect(r.accountDisabled).toBe(true);

      const accAfter = (await pluginAccounts())[0];
      expect(accAfter?.accountPk).toBe(accBefore.accountPk);
      expect(accAfter?.status).toBe('disabled');
      /* 绑定一条不少，且响应自述与回表数一致 */
      expect(await bindingCount()).toBe(1);
      expect(r.bindingsKept).toBe(1);
      expect(r.bindingsRemoved).toBe(0);
      expect(r.bindingsUnchanged).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('多账号插件：默认**每一个**账户都被删（旧实现 find() 只处理第一个）', async () => {
    /**
     * D-68 顺带修的缺陷：旧代码用 `.find()` 取单个账户，
     * 多账号插件卸载时第二个及以后的账户既不停用也不删除，
     * 留在库里指向一个已不存在的插件。症状是"卸载了，供应商页还有两个账号"。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      for (const name of ['账号甲', '账号乙', '账号丙']) {
        const made = await makeAccount(app, name);
        expect(made.statusCode).toBe(200);
      }
      expect((await pluginAccounts()).length).toBe(3);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().accountsRemoved).toBe(3);

      expect(await pluginAccounts(), '还有账户残留 —— 卸载没有覆盖全部账户').toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('多账号 + removeAccounts=false：每一个都停用，无一漏掉', async () => {
    /**
     * 与上一例同一个 `find()` 缺陷的另一侧：保留分支如果只停用第一个，
     * 剩下的账户仍是 active —— 它们指向一个没有代码的插件，
     * 选路时会被跳过，但界面显示"启用中"，属于谎报状态。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      for (const name of ['甲', '乙']) {
        expect((await makeAccount(app, name)).statusCode).toBe(200);
      }

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
        payload: { removeAccounts: false },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().accountsDisabled).toBe(2);

      const after = await pluginAccounts();
      expect(after.length).toBe(2);
      expect(after.every((a) => a.status === 'disabled'), '有账户仍是 active').toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('无账户的插件也能卸载：accountsRemoved / accountsDisabled 都是 0，不报错', async () => {
    /**
     * 空账户是最常见的卸载场景（装了没登录就删）。这条钉住"没账户"
     * 不会被当成异常 —— 之前的实现里 `acc` 为 null，几个字段会算出
     * 奇怪的默认值，而调用方无从分辨"没账户"和"删失败"。
     */
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]) });
    try {
      await enablePlugin(app);
      expect(await pluginAccounts()).toEqual([]);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      expect(r.removed).toBe(true);
      expect(r.accountsRemoved).toBe(0);
      expect(r.accountsDisabled).toBe(0);
      expect(r.bindingsKept).toBe(0);
      expect(r.bindingsRemoved).toBe(0);
      /* 没删账户就没有"绑定不该变"这回事，不应被报成 false */
      expect(r.bindingsUnchanged).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
