/**
 * 两套插件鉴权契约的兼容（D-58）。
 *
 * magpie/OpenCode 生态里，运行时插件的 loader 与登录结果有**两种**形状：
 *
 *   oauth 系（autoclaw / codearts / loomy / minimax / catpaw / workbuddy）
 *     · 登录结果 `{ type: "oauth", access, refresh, expires }`
 *     · loader   `{ baseURL, fetch }`
 *
 *   api 系（magpie 的 API-key 插件，如 astudio）
 *     · 登录结果 `{ type: "api", key, metadata }`
 *     · loader   `{ baseURL, apiKey }`  —— 没有 fetch，由内核自己带 Bearer
 *
 * 宿主早先只实现 oauth 系，对 api 系插件产生两个**静默**故障：
 *   ① 登录显示成功，token 却落成空串（只读 `access`，不认 `key`）
 *   ② 投递永远 `loader_returned_no_fetch`（只认 `fetch`，不认 `apiKey`）
 *
 * 两者都不报错，所以这组用例钉住"归一侧的正确行为"本身，而不是某个报错文案。
 */
import { describe, expect, it } from 'vitest';
import { toRuntimeAuth, type StoredCredential } from '../src/runtime-dispatch';
import { prepareRuntimeDispatcher } from '../src/runtime-adapter';
import type { LoadedRuntimePlugin, RuntimeAuth } from '../src/runtime';

function cred(over: Partial<StoredCredential> = {}): StoredCredential {
  return {
    accessToken: 'tok',
    refreshToken: null,
    expiresAt: null,
    accountId: 'acc',
    meta: null,
    ...over,
  };
}

/** 造一个只暴露 `auth.loader` 的插件实例（其余钩子本组用例都不需要） */
function pluginWith(loader: (getAuth: () => Promise<RuntimeAuth | undefined>) => Promise<unknown>) {
  const inst = { auth: { loader } };
  return {
    id: 'p',
    instance: inst,
    perProvider: new Map(),
  } as unknown as LoadedRuntimePlugin;
}

describe('toRuntimeAuth：两套契约的字段都要给到插件', () => {
  it('oauth 系：type=oauth、access 原样，行为不变', () => {
    const a = toRuntimeAuth(cred({ accessToken: 'at', refreshToken: 'rt', meta: { device_id: 'd1' } }));
    expect(a.type).toBe('oauth');
    expect(a.access).toBe('at');
    expect(a.refresh).toBe('rt');
    expect(a.device_id).toBe('d1');
  });

  it('api 系：meta.authType 记着 api，就还原成 api（否则插件自己判成未登录）', () => {
    const a = toRuntimeAuth(cred({ accessToken: 'astudio-token', meta: { authType: 'api' } }));
    expect(a.type).toBe('api');
  });

  it('登录结果里的 type 不能当鉴权类型用（它是 success/failed）', () => {
    /**
     * 这条钉住一个真实踩过的坑：若有人把 `type: "success"` 当鉴权类型存下来，
     * `toRuntimeAuth` 会看到 `authType` 是 undefined（因为存的是 `type` 键），
     * 回落 oauth，于是 API-key 系插件的 usage 恒返回空对象。
     * 断言：meta 里只有 `type` 而没有 `authType` 时，必须回落 oauth。
     */
    const a = toRuntimeAuth(cred({ meta: { type: 'success' } }));
    expect(a.type).toBe('oauth');
  });

  it('无论哪套契约，key 与 access 都同时给出', () => {
    /* 只读 access 的插件不影响；只读 key 的 api 系插件因此可用 */
    const a = toRuntimeAuth(cred({ accessToken: 'tok' }));
    expect(a.access).toBe('tok');
    expect(a.key).toBe('tok');
  });

  it('meta 里的 metadata 摊平回顶层：astudio 的 Cookie 会话靠它', () => {
    const session = { accountId: '16588370184', ssoSessionId: 'sso' };
    const a = toRuntimeAuth(cred({ meta: { authType: 'api', metadata: { session } } }));
    expect((a as Record<string, unknown>).metadata).toEqual({ session });
  });

  it('meta.authType 不是 api 时一律回落 oauth（存量数据行为不变）', () => {
    for (const t of [undefined, 'oauth', '', 'weird', 42]) {
      const a = toRuntimeAuth(cred({ meta: t === undefined ? null : { authType: t } }));
      expect(a.type).toBe('oauth');
    }
  });
});

describe('prepareRuntimeDispatcher：只有 apiKey 的插件也能出投递器', () => {
  it('loader 返回 { baseURL, apiKey }（无 fetch）→ 成功，不再 no_fetch', async () => {
    const r = await prepareRuntimeDispatcher({
      plugin: pluginWith(async () => ({ baseURL: 'https://gw.example/api', apiKey: 'k-123' })),
      getAuth: async () => ({ type: 'api', key: 'k-123' } as RuntimeAuth),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.dispatcher.baseUrl).toBe('https://gw.example/api');
  });

  it('补出来的 fetch 会带上 Bearer，并顶掉调用方原有的 Authorization', async () => {
    const r = await prepareRuntimeDispatcher({
      plugin: pluginWith(async () => ({ baseURL: 'https://gw.example/api', apiKey: 'k-123' })),
      getAuth: async () => ({ type: 'api', key: 'k-123' } as RuntimeAuth),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    /* 拦下真实出站：只验证头，不发网络 */
    const realFetch = globalThis.fetch;
    let seen: Headers | null = null;
    globalThis.fetch = (async (_i: unknown, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      await r.dispatcher.fetch('https://gw.example/api/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer placeholder', 'content-type': 'application/json' },
        body: '{}',
      });
    } finally {
      globalThis.fetch = realFetch;
    }

    const h = seen as Headers | null;
    expect(h).not.toBeNull();
    expect(h!.get('authorization')).toBe('Bearer k-123');
    expect(h!.get('content-type')).toBe('application/json');
  });

  it('插件自己给了 fetch 时，优先用它（不注入 apiKey 逻辑）', async () => {
    const marker = 'https://plugin-own.example/x';
    let called = '';
    const r = await prepareRuntimeDispatcher({
      plugin: pluginWith(async () => ({
        baseURL: 'https://gw.example',
        apiKey: 'ignored',
        fetch: async (i: string | URL | Request) => {
          called = typeof i === 'string' ? i : i instanceof URL ? i.href : i.url;
          return new Response('ok', { status: 200 });
        },
      })),
      getAuth: async () => ({ type: 'oauth', access: 'a' } as RuntimeAuth),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await r.dispatcher.fetch(marker);
    expect(called).toBe(marker);
  });

  it('既没有 fetch 也没有 apiKey → 仍然 no_fetch（不能假装成功）', async () => {
    const r = await prepareRuntimeDispatcher({
      plugin: pluginWith(async () => ({ baseURL: 'https://gw.example' })),
      getAuth: async () => ({ type: 'oauth', access: 'a' } as RuntimeAuth),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('loader_returned_no_fetch');
  });

  it('apiKey 是空串不算可用凭据 → no_fetch', async () => {
    const r = await prepareRuntimeDispatcher({
      plugin: pluginWith(async () => ({ baseURL: 'https://gw.example', apiKey: '' })),
      getAuth: async () => ({ type: 'api' } as RuntimeAuth),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('loader_returned_no_fetch');
  });
});
