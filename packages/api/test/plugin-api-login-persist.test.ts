/**
 * `api` 型登录必须落库（回归）。
 *
 * ── 这个测试守的是什么 ──
 * 落库原先只发生在 poll 端点里，理由是「oauth / code 型 start 只会返回
 * pending，前端必然轮询」。但 `api` 型（粘贴 key）的 `authorize` 是**同步**
 * 返回 `{ type: 'success' }`，前端看到 success 就 `emit('changed')` +
 * `load()`，**不启动轮询** —— poll 端点根本不会被调用。
 *
 * 症状：界面提示「登录成功」，回到账号列表仍是「未登录」。
 * 这个 bug 只影响 api 型插件，oauth 型的登录看起来完全正常，
 * 所以很容易被误判成"插件自己的问题"。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPluginCredential, listPluginCredentials } from '@airouter/storage';
import { ADMIN, createPluginFixture, type PluginFixture } from './plugin-fixture';

const API_PLUGIN_ID = 'apikey-demo';
const BASE = `/api/v1/admin/plugins/${API_PLUGIN_ID}`;

/** 只有 api 型登录方式的插件，authorize 同步返回 success */
const API_SOURCE = `
export const ApikeyAuthPlugin = async ({ client }) => ({
  auth: {
    provider: 'apikey',
    methods: [
      {
        type: 'api',
        label: '粘贴令牌',
        prompts: [{ type: 'password', key: 'token', message: '令牌' }],
        async authorize(inputs) {
          const token = String(inputs?.token ?? '').trim();
          if (!token) return { type: 'failed', error: '令牌必填' };
          return { type: 'success', key: token, accountId: 'acct-1' };
        },
      },
    ],
    async loader(getAuth) {
      const a = await getAuth();
      if (a?.type !== 'api' || !a.key) return {};
      return { baseURL: 'https://example.test/v1', apiKey: a.key };
    },
  },
});
`;

/** 把 api 型插件写进夹具的插件根目录（与 demo 并存） */
async function writeApiPlugin(root: string): Promise<void> {
  const dir = join(root, 'runtime', API_PLUGIN_ID);
  await mkdir(dir, { recursive: true });
  const entry = join(dir, 'index.mjs');
  await writeFile(entry, API_SOURCE, 'utf8');
  const sha = createHash('sha256').update(API_SOURCE).digest('hex');
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      id: API_PLUGIN_ID,
      version: '1.0.0',
      protocols: ['openai_chat'],
      permissions: {
        readablePaths: [],
        allowedOutboundHosts: ['example.test'],
        mayDecryptSecrets: false,
        mayReadSystemCredentials: false,
      },
      runtime: {
        kind: 'esm',
        entry: 'index.mjs',
        sha256: sha.slice(0, 16),
        providers: ['apikey'],
        loginHints: ['粘贴访问令牌'],
      },
    }, null, 2),
    'utf8',
  );
}

let F: PluginFixture;

beforeAll(async () => {
  F = await createPluginFixture();
}, 60_000);

afterAll(async () => {
  await F.dispose();
});

beforeEach(async () => {
  await F.reset();
  // reset() 会重建根目录并写入 demo 插件，这里把 api 型插件补上
  await writeApiPlugin(F.root());
});

describe('api 型登录落库', () => {
  it('start 直接 success 时凭据立即落库，无需轮询', async () => {
    const { app } = await F.appWithPlugin({
      /** demo 之外还要启用这个 api 型插件 */
      enabledRuntimePlugins: new Set(['demo-runtime', API_PLUGIN_ID]),
    });

    const acct = await app.inject({
      method: 'POST', url: `${BASE}/accounts`, headers: ADMIN,
      payload: { name: 'k1', provider: 'apikey' },
    });
    expect(acct.statusCode).toBe(200);
    const slot = acct.json().slot as string;

    // 登录：start 就返回 success（api 型没有中间态）
    const started = await app.inject({
      method: 'POST', url: `${BASE}/auth/start`, headers: ADMIN,
      payload: { provider: 'apikey', methodIndex: 0, inputs: { token: 'secret-abc' }, slot },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().state).toBe('success');

    // ── 关键断言：一次 poll 都不打，凭据也必须在库里 ──
    const creds = await listPluginCredentials(F.db, API_PLUGIN_ID);
    expect(creds).toHaveLength(1);
    expect(creds[0]!.slot).toBe(slot);
    expect(creds[0]!.hasAccess).toBe(true);

    // 摘要里不含 token（这是摘要的契约），取完整凭据核对内容
    const full = await getPluginCredential(F.db, API_PLUGIN_ID, 'apikey', slot);
    expect(full!.accessToken).toBe('secret-abc');
    /** methodType 必须落成 api，否则 loader/usage/checkin 的守卫会判未登录 */
    expect((full!.meta as Record<string, unknown>).authType).toBe('api');

    // 幂等：再 poll 一次不会写出第二行
    const sid = started.json().sessionId as string;
    await app.inject({ method: 'GET', url: `${BASE}/auth/sessions/${sid}`, headers: ADMIN });
    expect(await listPluginCredentials(F.db, API_PLUGIN_ID)).toHaveLength(1);
  });

  it('authorize 返回 failed 时不写凭据', async () => {
    const { app } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set(['demo-runtime', API_PLUGIN_ID]),
    });
    const started = await app.inject({
      method: 'POST', url: `${BASE}/auth/start`, headers: ADMIN,
      payload: { provider: 'apikey', methodIndex: 0, inputs: { token: '' } },
    });
    expect(started.statusCode).toBe(200);
    expect(started.json().state).toBe('failed');
    expect(await listPluginCredentials(F.db, API_PLUGIN_ID)).toHaveLength(0);
  });
});
