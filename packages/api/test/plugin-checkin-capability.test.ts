/**
 * 账号视图的签到能力标记（canCheckin）—— 前端据此隐藏签到按钮。
 *
 * ── 为什么按账号而不是按插件 ──
 * 一个运行时插件的每个 provider 是独立工厂，能力可以不同：
 * 同一个包里 A 通道实现了 checkin、B 通道没有。按插件整体标一个布尔值，
 * B 通道的账号就会留下一个"点了必失败"的按钮，看起来像网关坏了。
 *
 * 所以这里按 (插件, 账号的 provider) 取实例判断，与自动签到候选名单
 * （plugin-checkin-routes.candidates）用同一处解析，避免两处口径漂移。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ADMIN, DEMO_PLUGIN_ID, PLUGIN_SOURCE,
  createPluginFixture, type PluginFixture,
} from './plugin-fixture';

const NO_CHECKIN_ID = 'no-checkin';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

/** 写一个除签到钩子外与 demo 完全相同的插件（方法改名即等价于没有钩子） */
async function writeNoCheckinPlugin(): Promise<void> {
  const dir = join(F.root(), 'runtime', NO_CHECKIN_ID);
  await mkdir(dir, { recursive: true });
  const source = PLUGIN_SOURCE.replace(
    '    async checkin(getAuth) {',
    '    checkinDisabled(getAuth) {',
  );
  expect(source).not.toContain('async checkin(');
  await writeFile(join(dir, 'index.mjs'), source, 'utf8');

  const sha = createHash('sha256').update(source).digest('hex');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id: NO_CHECKIN_ID,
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

interface ViewRow {
  accountPk: string;
  loggedIn: boolean;
  canCheckin: boolean;
}

async function accountRows(
  app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
  pluginId = DEMO_PLUGIN_ID,
): Promise<ViewRow[]> {
  const r = await app.inject({
    method: 'GET', url: `/api/v1/admin/plugins/${pluginId}/accounts`, headers: ADMIN,
  });
  expect(r.statusCode).toBe(200);
  return r.json().data as ViewRow[];
}

async function makeAccount(
  app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
  pluginId: string,
): Promise<void> {
  const r = await app.inject({
    method: 'POST', url: `/api/v1/admin/plugins/${pluginId}/accounts`, headers: ADMIN,
    payload: { name: '能力测试号', provider: 'demo' },
  });
  expect(r.statusCode).toBe(200);
}

describe('账号级签到能力标记', () => {
  it('实现了 checkin 的插件：账号 canCheckin=true', async () => {
    const { app } = await F.appWithPlugin();
    try {
      await makeAccount(app, DEMO_PLUGIN_ID);
      const rows = await accountRows(app);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.canCheckin).toBe(true);
    } finally { await app.close(); }
  });

  it('没有 checkin 钩子的插件：账号 canCheckin=false', async () => {
    await writeNoCheckinPlugin();
    const { app } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set([NO_CHECKIN_ID]),
    });
    try {
      await makeAccount(app, NO_CHECKIN_ID);
      const rows = await accountRows(app, NO_CHECKIN_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.canCheckin).toBe(false);
    } finally { await app.close(); }
  });

  it('插件代码未加载：账号 canCheckin=false（能力未知时保守隐藏按钮）', async () => {
    const { app } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      /* 建账号不要求代码已加载（账户可以先备好），但此刻没有实例可判能力 */
      await makeAccount(app, DEMO_PLUGIN_ID);
      const rows = await accountRows(app);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.canCheckin).toBe(false);
    } finally { await app.close(); }
  });

  it('canCheckin 与登录状态无关：未登录账号也能识别出有签到能力', async () => {
    const { app } = await F.appWithPlugin();
    try {
      await makeAccount(app, DEMO_PLUGIN_ID);
      const rows = await accountRows(app);
      /* 新账号没有凭据；前端仍以 loggedIn && canCheckin 两个条件共同决定按钮 */
      expect(rows[0]!.loggedIn).toBe(false);
      expect(rows[0]!.canCheckin).toBe(true);
    } finally { await app.close(); }
  });
});
