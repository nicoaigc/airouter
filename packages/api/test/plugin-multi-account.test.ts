/**
 * 插件多账号回归（D-37）。
 *
 * 核心命题：**一个插件可以登录多个账号，且互不干扰**。
 * 要证伪的失败模式有四种，每一种都曾经是"看起来正常"的：
 *  ① 第二次登录 upsert 覆盖第一次 → 界面仍显示两个账号，其实共用一个 token
 *  ② 插件的 `client.auth.set` 是进程级共享的，不知道账号 → 悄悄写回 default
 *  ③ 登出按 (plugin, provider) 清整行 → 退一个，全部掉线
 *  ④ 候选不带槽位 → 数据面重新塌回第一份凭据
 *
 * 用真实插件跑登录流程，而不是只测 repo 函数：② 只有在插件回调里
 * 真的调用 auth.set 时才会暴露。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  clearPluginCredential,
  getPluginCredential,
  listAccounts,
  listPluginCredentials,
  setPluginCredential,
} from '@airouter/storage';
import { addBinding, createRouteAlias } from '@airouter/admin';
import { expandCandidates } from '../src/candidate-expand';
import { resolvePluginTarget } from '../src/plugin-bridge';
import { ADMIN, DEMO_PLUGIN_ID, createPluginFixture, type PluginFixture } from './plugin-fixture';

let F: PluginFixture;

const BASE = '/api/v1/admin/plugins/demo-runtime';

beforeAll(async () => {
  F = await createPluginFixture();
}, 60_000);

afterAll(async () => {
  await F.dispose();
});

beforeEach(async () => {
  await F.reset();
});

/** 走完整验证码登录（真实插件会顺带调 client.auth.set 回写凭据） */
async function login(
  app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
  slot: string,
): Promise<void> {
  const started = await app.inject({
    method: 'POST', url: `${BASE}/auth/start`, headers: ADMIN,
    payload: { provider: 'demo', methodIndex: 0, inputs: { phone: '13800138000' }, slot },
  });
  expect(started.statusCode).toBe(200);
  const { sessionId } = started.json();
  const done = await app.inject({
    method: 'POST', url: `${BASE}/auth/sessions/${sessionId}/code`, headers: ADMIN,
    payload: { code: '888888' },
  });
  expect(done.json().state).toBe('success');
  await app.inject({ method: 'GET', url: `${BASE}/auth/sessions/${sessionId}`, headers: ADMIN });
}

async function createAccount(
  app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
  name: string,
): Promise<{ accountPk: string; slot: string }> {
  const r = await app.inject({
    method: 'POST', url: `${BASE}/accounts`, headers: ADMIN,
    payload: { name, provider: 'demo' },
  });
  expect(r.statusCode).toBe(200);
  const b = r.json();
  expect(b.data).not.toBeNull();
  return { accountPk: b.data.accountPk as string, slot: b.slot as string };
}

describe('A. 凭据槽位隔离（存储层）', () => {
  it('同一 plugin+provider 的两个槽位各存一份，互不覆盖', async () => {
    await setPluginCredential(F.db, {
      pluginId: 'p', provider: 'demo', accessToken: 'token-default',
    });
    await setPluginCredential(F.db, {
      pluginId: 'p', provider: 'demo', slot: 'backup', accessToken: 'token-backup',
    });

    expect((await getPluginCredential(F.db, 'p', 'demo'))!.accessToken).toBe('token-default');
    expect((await getPluginCredential(F.db, 'p', 'demo', 'backup'))!.accessToken).toBe('token-backup');
    expect(await listPluginCredentials(F.db, 'p')).toHaveLength(2);
  });

  it('老写法（不传 slot）只覆盖 default，不动其它账号', async () => {
    await setPluginCredential(F.db, { pluginId: 'p', provider: 'demo', slot: 'backup', accessToken: 'keep' });
    await setPluginCredential(F.db, { pluginId: 'p', provider: 'demo', accessToken: 'v1' });
    await setPluginCredential(F.db, { pluginId: 'p', provider: 'demo', accessToken: 'v2' });

    expect((await getPluginCredential(F.db, 'p', 'demo'))!.accessToken).toBe('v2');
    expect((await getPluginCredential(F.db, 'p', 'demo', 'backup'))!.accessToken).toBe('keep');
  });

  it('带 slot 的删除只清一个；不带 slot 清全部（卸载语义）', async () => {
    await setPluginCredential(F.db, { pluginId: 'p', provider: 'demo', accessToken: 'a' });
    await setPluginCredential(F.db, { pluginId: 'p', provider: 'demo', slot: 'backup', accessToken: 'b' });

    expect(await clearPluginCredential(F.db, 'p', 'demo', 'backup')).toBe(1);
    expect(await getPluginCredential(F.db, 'p', 'demo')).not.toBeNull();
    expect(await getPluginCredential(F.db, 'p', 'demo', 'backup')).toBeNull();

    expect(await clearPluginCredential(F.db, 'p', 'demo')).toBe(1);
    expect(await listPluginCredentials(F.db, 'p')).toHaveLength(0);
  });

  it('摘要带 slot 且不含任何 token 字段', async () => {
    await setPluginCredential(F.db, { pluginId: 'p', provider: 'demo', slot: 'backup', accessToken: 'secret-xyz' });
    const s = (await listPluginCredentials(F.db, 'p'))[0]!;
    expect(s.slot).toBe('backup');
    expect(JSON.stringify(s)).not.toContain('secret-xyz');
    expect(JSON.stringify(s)).not.toContain('accessToken');
  });
});

describe('B. 账号管理端点', () => {
  it('创建两个账号 → 槽位不同、provider 正确、初始待登录', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '主号');
      const b = await createAccount(app, '备用号');
      expect(a.slot).not.toBe(b.slot);

      const r = await app.inject({ method: 'GET', url: `${BASE}/accounts`, headers: ADMIN });
      const list = r.json().data;
      expect(list).toHaveLength(2);
      expect(list.every((x: { provider: string }) => x.provider === 'demo')).toBe(true);
      expect(list.every((x: { loggedIn: boolean }) => x.loggedIn === false)).toBe(true);
      expect(JSON.stringify(list)).not.toContain('accessToken');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未声明的 provider 与非法 slot 形状都被挡下', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const bad = await app.inject({
        method: 'POST', url: `${BASE}/accounts`, headers: ADMIN,
        payload: { provider: 'not-declared' },
      });
      expect(bad.statusCode).toBe(400);

      const badSlot = await app.inject({
        method: 'POST', url: `${BASE}/auth/start`, headers: ADMIN,
        payload: { provider: 'demo', slot: '../escape' },
      });
      expect(badSlot.statusCode).toBe(400);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('停用 / 删除只影响目标账号', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '主号');
      const b = await createAccount(app, '备用号');

      const paused = await app.inject({
        method: 'PATCH', url: `${BASE}/accounts/${a.accountPk}`, headers: ADMIN,
        payload: { status: 'disabled' },
      });
      expect(paused.json().status).toBe('disabled');
      const rows = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:demo-runtime');
      expect(rows.find((x) => x.accountPk === a.accountPk)!.status).toBe('disabled');
      expect(rows.find((x) => x.accountPk === b.accountPk)!.status).toBe('active');

      await setPluginCredential(F.db, { pluginId: 'demo-runtime', provider: 'demo', slot: a.slot, accessToken: 'a' });
      await setPluginCredential(F.db, { pluginId: 'demo-runtime', provider: 'demo', slot: b.slot, accessToken: 'b' });
      const del = await app.inject({
        method: 'DELETE', url: `${BASE}/accounts/${a.accountPk}`, headers: ADMIN,
      });
      expect(del.json().credentialsCleared).toBe(1);
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo', a.slot)).toBeNull();
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo', b.slot)).not.toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 两次登录互不覆盖（含插件 auth.set 回写）', () => {
  it('给新账号登录不会污染 default，两份凭据同时存在', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /* 先让 default 有一份"另一个账号"的凭据，token 故意不同 */
      await setPluginCredential(F.db, {
        pluginId: 'demo-runtime', provider: 'demo', accessToken: 'token-of-default-account',
      });
      const b = await createAccount(app, '备用号');

      await login(app, b.slot);

      expect((await getPluginCredential(F.db, 'demo-runtime', 'demo'))!.accessToken)
        .toBe('token-of-default-account');
      const backup = await getPluginCredential(F.db, 'demo-runtime', 'demo', b.slot);
      expect(backup).not.toBeNull();
      expect(backup!.accessToken).toBe('access-token-demo');
      expect(await listPluginCredentials(F.db, 'demo-runtime')).toHaveLength(2);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('会话视图带回 slot，/auth 状态按槽位分组', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const b = await createAccount(app, '备用号');
      const started = await app.inject({
        method: 'POST', url: `${BASE}/auth/start`, headers: ADMIN,
        payload: { provider: 'demo', methodIndex: 0, inputs: { phone: '13800138000' }, slot: b.slot },
      });
      expect(started.json().slot).toBe(b.slot);

      await login(app, b.slot);
      const state = await app.inject({ method: 'GET', url: `${BASE}/auth`, headers: ADMIN });
      const creds = state.json().credentials as Array<{ slot: string }>;
      expect(creds.map((c) => c.slot)).toContain(b.slot);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('单独登出只清目标账号，其它槽位仍在', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const b = await createAccount(app, '备用号');
      await login(app, 'default');
      await login(app, b.slot);
      expect(await listPluginCredentials(F.db, 'demo-runtime')).toHaveLength(2);

      const out = await app.inject({
        method: 'DELETE', url: `${BASE}/auth?provider=demo&slot=${b.slot}`, headers: ADMIN,
      });
      expect(out.json().cleared).toBe(1);
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo', b.slot)).toBeNull();
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).not.toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 数据面按账号取各自的 token', () => {
  it('两个候选带不同 slot → resolvePluginTarget 交出不同的 fetch', async () => {
    const { app, runtimePlugins, loginSessions } = await F.appWithPlugin();
    try {
      await setPluginCredential(F.db, {
        pluginId: 'demo-runtime', provider: 'demo', accessToken: 'token-A',
        expiresAt: Date.now() + 3_600_000,
      });
      await setPluginCredential(F.db, {
        pluginId: 'demo-runtime', provider: 'demo', slot: 'backup', accessToken: 'token-B',
        expiresAt: Date.now() + 3_600_000,
      });

      const deps = { db: F.db, registry: runtimePlugins };
      const a = await resolvePluginTarget(deps, { pluginProvider: 'demo', pluginSlot: 'default' });
      const b = await resolvePluginTarget(deps, { pluginProvider: 'demo', pluginSlot: 'backup' });
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      if (a.ok !== true || b.ok !== true) return;
      expect(a.slot).toBe('default');
      expect(b.slot).toBe('backup');

      const ra = await a.fetch('https://demo.example.com/v1/chat');
      const rb = await b.fetch('https://demo.example.com/v1/chat');
      expect((await ra.json() as { echoedAuth: string }).echoedAuth).toBe('token-A');
      expect((await rb.json() as { echoedAuth: string }).echoedAuth).toBe('token-B');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('候选展开把账户的 slot 带到下游', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const b = await createAccount(app, '备用号');
      await createRouteAlias(F.db, { alias: 'demo-alias' });
      const rows = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:demo-runtime');
      for (const r of rows) {
        await addBinding(F.db, 'demo-alias', { accountPk: r.accountPk, realModel: 'demo-fast' });
      }
      const candidates = await expandCandidates(F.db, 'demo-alias', { defaultAuthStyle: 'bearer' });
      expect(candidates).toHaveLength(rows.length);
      expect(candidates.some((c) => (c as { pluginSlot?: string }).pluginSlot === b.slot)).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('E. 启停覆盖全部账号', () => {
  it('停用插件时该插件下每个账号都标为 disabled', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      await createAccount(app, '备用号 1');
      await createAccount(app, '备用号 2');
      /* 启用一次（D-43：启用不建账号，也不会动这两个） */
      const enabled = await app.inject({
        method: 'POST', url: `${BASE}/enable`, headers: ADMIN,
        payload: { acknowledgedCode: true, acknowledgedPaths: [] },
      });
      expect(enabled.statusCode).toBe(200);

      const before = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:demo-runtime');
      /* 精确 2 条 —— 启用既不多建，也不删掉使用者建的 */
      expect(before).toHaveLength(2);
      expect(before.every((x) => x.status === 'active')).toBe(true);

      const disabled = await app.inject({ method: 'POST', url: `${BASE}/disable`, headers: ADMIN });
      expect(disabled.statusCode).toBe(200);
      const after = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:demo-runtime');
      expect(after.every((x) => x.status === 'disabled')).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

/**
 * 双通道插件：两个导出名分别对应清单里的两个 provider。
 * 用来证明"启用只建一条账户、plugin_provider 写死第一个"已修复。
 */
const DUAL_SOURCE = `
export const DemoAuthPlugin = async () => ({
  config: async () => {},
  auth: { provider: 'demo', methods: [], async loader() { return {}; } },
});
export const DemocnAuthPlugin = DemoAuthPlugin;
`;

async function writeDualPlugin(root: string): Promise<void> {
  const dir = join(root, 'runtime', 'dual');
  await mkdir(dir, { recursive: true });
  const entry = join(dir, 'index.mjs');
  await writeFile(entry, DUAL_SOURCE, 'utf8');
  const sha = createHash('sha256').update(await readFile(entry)).digest('hex');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id: 'dual',
    version: '1.0.0',
    protocols: ['openai_chat'],
    permissions: {
      readablePaths: [],
      allowedOutboundHosts: ['demo.example.com'],
      mayDecryptSecrets: false,
      mayReadSystemCredentials: false,
    },
    runtime: {
      kind: 'esm', entry: 'index.mjs', sha256: sha.slice(0, 16),
      providers: ['demo', 'democn'], loginHints: [],
    },
  }, null, 2), 'utf8');
}

describe('F. 多 provider 插件：通道由使用者逐个选，启用不替他建', () => {
  /**
   * ── 这一组的行为在 D-43 反转 ──
   * D-37 让启用时"每个声明的 provider 各建一条 default 账户"，是为了让
   * 双通道插件的两条通道都能进选路。但那是替使用者选通道：一个声明
   * 「国内 + 国际」的插件启用后立刻多出两条账号，其中一条他不用，
   * 还得手工删掉 —— 而"用哪个通道"只有他自己知道。
   */
  it('启用不建任何账户；每个通道的账户都是新增时明确指定的', async () => {
    await writeDualPlugin(F.root());
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set(['dual']),
    });
    try {
      const url = '/api/v1/admin/plugins/dual/enable';
      const first = await app.inject({
        method: 'POST', url, headers: ADMIN,
        payload: { acknowledgedCode: true, acknowledgedPaths: [] },
      });
      expect(first.statusCode).toBe(200);
      /* 启用只授权 + 加载代码，不产生账号 */
      expect((await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:dual'))
        .toHaveLength(0);
      /* 零账号时指向新增账号 */
      expect(first.json().nextAction).toBe('create_account');

      /* 使用者自己选通道：先建国内，再建国际 */
      for (const provider of ['demo', 'democn']) {
        const r = await app.inject({
          method: 'POST', url: '/api/v1/admin/plugins/dual/accounts', headers: ADMIN,
          payload: { name: `账号-${provider}`, provider },
        });
        expect(r.statusCode).toBe(200);
      }

      const rows = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:dual');
      expect(rows).toHaveLength(2);
      expect(rows.map((x) => x.pluginProvider).sort()).toEqual(['demo', 'democn']);
      /* 每个账号一个独立槽位：凭据互不覆盖 */
      const slots = rows.map((x) => x.pluginSlot ?? 'default');
      expect(new Set(slots).size).toBe(2);

      /* 幂等启用：不会因为再点一次启用就多出账户 */
      const again = await app.inject({
        method: 'POST', url, headers: ADMIN,
        payload: { acknowledgedCode: true, acknowledgedPaths: [] },
      });
      expect(again.statusCode).toBe(200);
      expect((await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:dual'))
        .toHaveLength(2);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('启用时会复用已有账户（不重复建、也不清掉它的 Key）', async () => {
    await writeDualPlugin(F.root());
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set(['dual']),
    });
    try {
      const created = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/dual/accounts', headers: ADMIN,
        payload: { name: '先建好的', provider: 'demo' },
      });
      expect(created.statusCode).toBe(200);
      const before = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:dual');

      const en = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/dual/enable', headers: ADMIN,
        payload: { acknowledgedCode: true, acknowledgedPaths: [] },
      });
      expect(en.statusCode).toBe(200);

      const after = (await listAccounts(F.db)).filter((x) => x.providerType === 'plugin:dual');
      /* 数量不变、accountPk 不变 —— 启用不能"接管"用户建的账号 */
      expect(after.map((x) => x.accountPk).sort()).toEqual(before.map((x) => x.accountPk).sort());
      /* 已有账户时 nextAction 回到 login_required */
      expect(en.json().nextAction).toBe('login_required');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

/**
 * D-41 · 账号是容器，登录是账号上的动作。
 *
 * ── 为什么这条要在后端钉住 ──
 * 界面曾经在插件卡片上同时给「登录」和「账号」两个平级按钮。那个「登录」
 * 不指定账号，隐式落到 `default` 槽位 —— 多账号下说不清登的是谁，
 * 还会安静改掉 default 那个账号的凭据。
 *
 * 前端能删掉按钮，但"删得对不对"取决于列表是否如实说出账号层面的真相：
 * 有几个账号、其中几个已登录。只有 `credentialsPresent`（插件级布尔）
 * 是不够的 —— 它无法区分「两个账号里只有一个登录了」，
 * 于是卡片会把"部分可用"说成"可用"，或者把"部分可用"说成"未登录"。
 */
describe('D-41 · 列表的账号概况（登录挂在账号上，不是插件上）', () => {
  const PID = DEMO_PLUGIN_ID;
  const P = '/api/v1/admin';

  async function listOne(app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app']) {
    const r = await app.inject({ method: 'GET', url: `${P}/plugins`, headers: ADMIN });
    expect(r.statusCode).toBe(200);
    return (r.json().data as Array<Record<string, unknown>>).find((x) => x.id === PID)!;
  }

  it('零账号时如实报 0/0，而不是省略字段让前端猜', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const row = await listOne(app);
      expect(row.accountCount).toBe(0);
      expect(row.loggedInCount).toBe(0);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('两个账号、只有一个拿到凭据 → 1/2（插件级 credentialsPresent 说不清这件事）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /* 走真实端点建两个账号，避免手工造行绕过断言 */
      const a1 = await app.inject({
        method: 'POST', url: `${P}/plugins/${PID}/accounts`, headers: ADMIN,
        payload: { name: '订阅号 A' },
      });
      const a2 = await app.inject({
        method: 'POST', url: `${P}/plugins/${PID}/accounts`, headers: ADMIN,
        payload: { name: '订阅号 B' },
      });
      expect(a1.statusCode).toBe(200);
      expect(a2.statusCode).toBe(200);

      let row = await listOne(app);
      expect(row.accountCount).toBe(2);
      expect(row.loggedInCount).toBe(0);

      /** 只给第一个账号写凭据 */
      const slot = a1.json().data.slot as string;
      await setPluginCredential(F.db, {
        pluginId: PID,
        provider: 'demo',
        slot,
        accessToken: 'token-a',
        refreshToken: null,
        expiresAt: null,
        accountId: 'acc-a',
        meta: null,
      });

      row = await listOne(app);
      expect(row.accountCount).toBe(2);
      expect(row.loggedInCount).toBe(1);
      /* 插件整体"有凭据"= true，但它掩盖了"另一个账号还没登录" */
      expect(row.credentialsPresent).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

/**
 * D-44 · 账号名可编辑。
 *
 * ── 为什么只有名称能改 ──
 * 插件账户在供应商页是只读的（D-38）：`providerType` / `pluginProvider` /
 * `pluginSlot` 三者共同决定这个账号读哪份凭据，手改会让账户与凭据脱钩
 * ——D-42 那个「登录完还是待登录」就是脱钩后的样子。而 `name` 不参与
 * 任何选路或凭据查找（全是靠 accountPk / plugin_provider / plugin_slot），
 * 它纯粹是给人看的标签。所以它是唯一可以自由编辑的字段。
 *
 * 这组用例要钉住的正是这个边界：**名称能改，凭据指向不能动**。
 */
describe('G. 账号改名（只改标签，不动凭据指向）', () => {
  const P = '/api/v1/admin';

  function patch(
    app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
    accountPk: string,
    payload: Record<string, unknown>,
  ) {
    return app.inject({
      method: 'PATCH', url: `${P}/plugins/${DEMO_PLUGIN_ID}/accounts/${accountPk}`,
      headers: ADMIN, payload,
    });
  }

  it('改名成功，且 provider / slot / accountPk 一个都不变', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '原来叫这个');
      await setPluginCredential(F.db, {
        pluginId: DEMO_PLUGIN_ID, provider: 'demo', slot: a.slot,
        accessToken: 'tok', refreshToken: 'ref', expiresAt: null, accountId: 'acc', meta: null,
      });

      const r = await patch(app, a.accountPk, { name: '改过之后的名字' });
      expect(r.statusCode).toBe(200);
      expect(r.json().name).toBe('改过之后的名字');

      const rows = (await listAccounts(F.db)).filter((x) => x.accountPk === a.accountPk);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.name).toBe('改过之后的名字');
      /* 凭据指向没动 —— 这是改名与"改配置"的分界线 */
      expect(rows[0]?.pluginProvider).toBe('demo');
      expect(rows[0]?.pluginSlot).toBe(a.slot);
      expect(rows[0]?.providerType).toBe(`plugin:${DEMO_PLUGIN_ID}`);

      /* 凭据仍能按原 (provider, slot) 读到 —— 改名不该把账号挤下线 */
      const cred = await getPluginCredential(F.db, DEMO_PLUGIN_ID, 'demo', a.slot);
      expect(cred?.accessToken).toBe('tok');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('名称两端空格被去掉（否则列表里看不出差别，排序也会飘）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, 'x');
      const r = await patch(app, a.accountPk, { name: '  中间有空格 的名字  ' });
      expect(r.statusCode).toBe(200);
      expect(r.json().name).toBe('中间有空格 的名字');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('空名 / 纯空格被拒绝：空标签的行在列表里无法辨认', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '保留原名');
      for (const bad of ['', '   ', '\t\n']) {
        const r = await patch(app, a.accountPk, { name: bad });
        expect(r.statusCode).toBe(400);
        expect(r.json().error.details?.reason ?? r.json().error.code).toBeTruthy();
      }
      /* 失败不应留下副作用 */
      const rows = (await listAccounts(F.db)).filter((x) => x.accountPk === a.accountPk);
      expect(rows[0]?.name).toBe('保留原名');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('超过 64 字符被拒绝（与创建时同一上限）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, 'short');
      const r = await patch(app, a.accountPk, { name: 'z'.repeat(65) });
      expect(r.statusCode).toBe(400);
      const ok = await patch(app, a.accountPk, { name: 'z'.repeat(64) });
      expect(ok.statusCode).toBe(200);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('非字符串 name 被拒绝，不会写成 "[object Object]" 这种名字', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, 'safe');
      const r = await patch(app, a.accountPk, { name: { evil: true } });
      expect(r.statusCode).toBe(400);
      const rows = (await listAccounts(F.db)).filter((x) => x.accountPk === a.accountPk);
      expect(rows[0]?.name).toBe('safe');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('什么都不传 → 400：PATCH 没有可更新字段时不该静默成功', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, 'noop');
      const r = await patch(app, a.accountPk, {});
      expect(r.statusCode).toBe(400);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('改名与启停可以一次做完，且两者互不覆盖', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '两件事一起做');
      const r = await patch(app, a.accountPk, { name: '新名字', status: 'disabled' });
      expect(r.statusCode).toBe(200);
      expect(r.json().name).toBe('新名字');
      expect(r.json().status).toBe('disabled');

      const rows = (await listAccounts(F.db)).filter((x) => x.accountPk === a.accountPk);
      expect(rows[0]?.name).toBe('新名字');
      expect(rows[0]?.status).toBe('disabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('只传 status 时名称不被清空（旧调用方逐字兼容）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '别把我改掉');
      const r = await patch(app, a.accountPk, { status: 'disabled' });
      expect(r.statusCode).toBe(200);
      expect(r.json().name).toBe('别把我改掉');
      const rows = (await listAccounts(F.db)).filter((x) => x.accountPk === a.accountPk);
      expect(rows[0]?.name).toBe('别把我改掉');
      expect(rows[0]?.status).toBe('disabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('改别的插件的账号 → 404（accountPk 存在但不在这个插件下）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '属于 demo-runtime');
      const r = await app.inject({
        method: 'PATCH', url: `${P}/plugins/another-plugin/accounts/${a.accountPk}`,
        headers: ADMIN, payload: { name: '越界改名' },
      });
      expect(r.statusCode).toBe(404);
      const rows = (await listAccounts(F.db)).filter((x) => x.accountPk === a.accountPk);
      expect(rows[0]?.name).toBe('属于 demo-runtime');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('供应商页仍然只读 —— 改名不能走那条路把 provider 一起改了', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await createAccount(app, '只读校验');
      const r = await app.inject({
        method: 'PATCH', url: `${P}/suppliers/${a.accountPk}`,
        headers: ADMIN, payload: { name: '绕过试试', providerType: 'openai' },
      });
      expect(r.statusCode).toBe(403);
      expect(r.json().error.details?.reason).toBe('plugin_managed_readonly');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
