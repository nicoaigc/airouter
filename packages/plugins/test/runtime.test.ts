/**
 * 可执行插件运行时的四道闸门（D-30）。
 *
 * ── 这组测试为什么重要 ──
 * `runtime.ts` 打开了一个原本刻意关闭的口子：让第三方 JS 在网关进程里跑，
 * 而那个进程手里有全部上游密钥。它没有"完全防住"的能力（文件头注释已如实
 * 写明），所以**闸门本身必须逐条守住** —— 只要有一道失效，整个安全叙事就塌。
 *
 * 四道闸门：
 *  ① 入口不得跳出插件目录
 *  ② 入口哈希必须与清单一致（防启用后被替换）
 *  ③ 必须显式确认（acknowledgedCode）
 *  ④ 域名白名单（在 loader.ts，另有用例覆盖）
 *
 * 测试用临时文件搭出手工插件，不依赖真实 magpie 包 ——
 * 若依赖它，这些闸门就会随第三方升级而静默失效。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  fileSha256,
  isInsideDir,
  loadRuntimePlugin,
  pickPluginExport,
  prepareRuntimeDispatcher,
  refreshRuntimeAuth,
  type RuntimeHost,
} from '@airouter/plugins';
import type { PluginManifest } from '@airouter/contracts';

let root: string;

/** 一个最小可用的 magpie 风格插件 */
const PLUGIN_SRC = `
export const DemoAuthPlugin = async ({ client }, options) => ({
  config: async (cfg) => {
    cfg.provider ??= {};
    cfg.provider.demo = { name: 'Demo', api: 'https://api.demo.example' };
  },
  auth: {
    provider: 'demo',
    async refresh(auth) {
      return { ...auth, access: 'fresh-access', refresh: 'fresh-refresh', expires: Date.now() + 3600_000 };
    },
    async loader(getAuth) {
      const auth = await getAuth();
      if (!auth?.access) return {};
      return {
        baseURL: 'https://api.demo.example',
        async fetch(input, init) {
          const headers = new Headers(init?.headers);
          headers.set('x-demo-token', String(auth.access));
          return fetch(input, { ...init, headers });
        },
      };
    },
  },
});
`;

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function manifest(over: Partial<PluginManifest> & { runtime?: unknown } = {}): PluginManifest {
  return {
    id: 'demo',
    version: '1.0.0',
    permissions: { readablePaths: [], allowedOutboundHosts: ['api.demo.example'], mayDecryptSecrets: false, mayReadSystemCredentials: false },
    protocols: ['openai_chat'],
    runtime: {
      kind: 'esm',
      entry: 'index.mjs',
      sha256: sha(PLUGIN_SRC),
      providers: ['demo'],
      loginHints: ['手机验证码'],
    },
    ...over,
  } as PluginManifest;
}

const host = (): RuntimeHost & { saved: unknown[] } => {
  const saved: unknown[] = [];
  return { auth: { set: async (p, a) => { saved.push({ p, a }); } }, saved };
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'airouter-rt-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makePlugin(dirName: string, src = PLUGIN_SRC): Promise<string> {
  const dir = join(root, dirName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.mjs'), src, 'utf8');
  return dir;
}

describe('A. 闸门① 入口不得跳出插件目录', () => {
  it('正常相对路径通过', () => {
    expect(isInsideDir('/a/b/index.mjs', '/a/b')).toBe(true);
  });

  it('用 .. 跳出目录被识别', () => {
    expect(isInsideDir('/a/b/../../../etc/passwd', '/a/b')).toBe(false);
    expect(isInsideDir('/a/b/../c/index.mjs', '/a/b')).toBe(false);
  });

  it('同名前缀的兄弟目录不算子路径（纯 startsWith 会误判）', () => {
    // '/a/bc' 不该被 '/a/b' 的 startsWith 判为子路径 —— 少了 sep 就会漏
    expect(isInsideDir('/a/bc/x.mjs', '/a/b')).toBe(false);
  });

  it('加载时 entry 写 ../../ 直接拒绝，且不执行任何代码', async () => {
    const dir = await makePlugin('escape');
    const m = manifest();
    m.runtime!.entry = '../../outside.mjs';
    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('entry_escapes_plugin_dir');
  });
});

describe('B. 闸门② 哈希钉死', () => {
  it('清单没写哈希 → 拒绝，并把实际哈希回传（供填进清单）', async () => {
    const dir = await makePlugin('nohash');
    const m = manifest();
    delete (m.runtime as { sha256?: string }).sha256;
    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('sha256_not_pinned');
      // 回传的值必须就是真实哈希，否则使用者填进去仍然对不上
      expect(r.detail).toBe(await fileSha256(join(dir, 'index.mjs')));
    }
  });

  it('代码被替换后哈希不符 → 拒绝（这是本闸门存在的唯一理由）', async () => {
    /**
     * 场景：使用者审阅并启用了 A 版代码，之后插件目录里的文件被换成 B 版。
     * 若只标记 `trusted: true`（静态），这个替换不会被发现。
     */
    const dir = await makePlugin('tampered');
    const m = manifest(); // 哈希对应原始 PLUGIN_SRC
    await writeFile(join(dir, 'index.mjs'), PLUGIN_SRC + '\n// injected\n', 'utf8');

    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('sha256_mismatch');
      expect(r.detail).toContain('pinned');
    }
  });

  it('允许只写哈希前 16 位（清单可读性）', async () => {
    const dir = await makePlugin('short');
    const m = manifest();
    m.runtime!.sha256 = sha(PLUGIN_SRC).slice(0, 16);
    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(true);
  });

  it('哈希大小写不影响判定', async () => {
    const dir = await makePlugin('case');
    const m = manifest();
    m.runtime!.sha256 = sha(PLUGIN_SRC).toUpperCase();
    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(true);
  });
});

describe('C. 闸门③ 显式确认', () => {
  it('未确认 → 拒绝加载，且不进入 import', async () => {
    const dir = await makePlugin('noack');
    const r = await loadRuntimePlugin({ dir, manifest: manifest(), host: host() });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('code_not_acknowledged');
  });

  it('确认后才真正加载成功，并回报实际哈希', async () => {
    const dir = await makePlugin('ack');
    const r = await loadRuntimePlugin({ dir, manifest: manifest(), host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.plugin.id).toBe('demo');
      expect(r.plugin.sha256).toBe(sha(PLUGIN_SRC));
      expect(r.plugin.providers).toEqual(['demo']);
    }
  });
});

describe('D. 导出挑选：不能随便抓一个函数', () => {
  it('优先 default', () => {
    const def = () => ({});
    const picked = pickPluginExport({ default: def, other: () => ({}) }, ['demo']);
    expect(picked).toBe(def);
  });

  it('无 default 时按 provider 名猜命名导出（AutoClaw 的形态）', () => {
    const named = () => ({});
    const picked = pickPluginExport({ AutoclawAuthPlugin: named, _internal: {} }, ['autoclaw']);
    expect(picked).toBe(named);
  });

  it('连字符 provider 也能拼出名字（autoclaw-cn → AutoclawCnAuthPlugin）', () => {
    const named = () => ({});
    const picked = pickPluginExport({ AutoclawCnAuthPlugin: named }, ['autoclaw-cn']);
    expect(picked).toBe(named);
  });

  it('没有任何函数导出 → null（不要瞎挑一个对象）', () => {
    expect(pickPluginExport({ foo: 1, bar: {} }, ['demo'])).toBeNull();
  });
});

describe('E. 适配器：插件 fetch 接到 deliver', () => {
  it('loader 交出的 fetch 被用作传输层，且能改 header', async () => {
    const dir = await makePlugin('adapter');
    const loaded = await loadRuntimePlugin({ dir, manifest: manifest(), host: host(), acknowledgedCode: true });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    let seenToken: string | null = null;
    const fakeDeliver = (async (o: { fetchImpl?: unknown; body: unknown }) => {
      // 用插件 fetch 发一次，验证 header 真的被注入
      const f = o.fetchImpl as (i: string, init: RequestInit) => Promise<Response>;
      await f('https://api.demo.example/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }).catch(() => undefined);
      return { ok: true as const, status: 200, body: { ok: 1 }, latencyMs: 1, headers: {} };
    }) as never;

    const prepared = await prepareRuntimeDispatcher({
      plugin: loaded.plugin,
      getAuth: async () => ({ type: 'oauth', access: 'tok-abc' }),
      deliverImpl: fakeDeliver,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.dispatcher.baseUrl).toBe('https://api.demo.example');

    // 桩住全局 fetch 以捕获插件注入的头
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_i: unknown, init: RequestInit) => {
      seenToken = new Headers(init.headers).get('x-demo-token');
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      await prepared.dispatcher.send({
        baseUrl: 'https://api.demo.example',
        path: '/v1/chat/completions',
        authStyle: 'bearer',
        secret: 'ignored',
        body: {},
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seenToken).toBe('tok-abc');
  });

  it('插件没有 loader → 明确报错，而不是静默走无鉴权请求', async () => {
    const noLoader = {
      id: 'x', providers: ['x'], sha256: 'abc',
      instance: { auth: { provider: 'x' } },
    };
    const r = await prepareRuntimeDispatcher({ plugin: noLoader as never, getAuth: async () => undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('plugin_auth_has_no_loader');
  });

  it('loader 抛异常 → 归为失败，不让异常冒到请求链路', async () => {
    const bad = {
      id: 'x', providers: ['x'], sha256: 'abc',
      instance: { auth: { provider: 'x', loader: async () => { throw new Error('boom'); } } },
    };
    const r = await prepareRuntimeDispatcher({ plugin: bad as never, getAuth: async () => undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('loader_failed');
  });
});

describe('F. 凭据续期', () => {
  it('合并而不是替换（device_id 等辅助字段不能丢）', async () => {
    /**
     * AutoClaw 的续期**强依赖 refresh token 里的 device_id claim**。
     * 若把插件返回的 {access, refresh} 直接替换掉整个 auth，
     * 下一次续期就找不到 device_id → 401。
     */
    const plugin = {
      id: 'x', providers: ['x'], sha256: 'abc',
      instance: {
        auth: {
          provider: 'x',
          refresh: async () => ({ access: 'new-access', refresh: 'new-refresh' }),
        },
      },
    };
    const next = await refreshRuntimeAuth(plugin as never, {
      type: 'oauth',
      access: 'old',
      refresh: 'old-refresh',
      accountId: 'user-1',
      device_id: 'device-abc',
    });
    expect(next?.access).toBe('new-access');
    expect(next?.refresh).toBe('new-refresh');
    // 这两个必须还在
    expect(next?.accountId).toBe('user-1');
    expect(next?.device_id).toBe('device-abc');
  });

  it('插件没有 refresh → 返回 undefined（纯 api-key 插件不是错误）', async () => {
    const plugin = { id: 'x', providers: ['x'], sha256: 'a', instance: { auth: { provider: 'x' } } };
    expect(await refreshRuntimeAuth(plugin as never, { type: 'api', access: 'k' })).toBeUndefined();
  });
});

/**
 * ── F. 清单 provider 与插件自称不一致（D-51）──
 *
 * 这一组锁的是**静默失效**：`pickPluginExports` 有一条宽松匹配
 * （`lower.startsWith(camel.toLowerCase()) && /plugin$/i.test(k)`），
 * 本意是让导出名不规范的包也能用。副作用是「清单写错一个连字符」
 * 变成了一件安静的事：
 *
 *   清单 `work-buddy` → 驼峰 `WorkBuddy` → 宽松命中 `WorkBuddyAuthPlugin`
 *   → 实例化成功 → 加载"成功" → 但插件 `auth.provider` 是 `"workbuddy"`
 *   → `methodsOf` 严格比较不通过 → 登录抽屉是空的
 *
 * 使用者的观测只有"这个插件启用着、加载没报错、账号也在，但登不了"。
 * 所以加载时就要把这个不一致记进 `providerMismatch`，让界面能说出原因。
 */
describe('F. provider 名字对不上时如实记录，不静默放过', () => {
  /** 插件自称 `workbuddy`，但清单声明 `work-buddy` */
  const MISMATCH_SRC = `
export const WorkBuddyAuthPlugin = async () => ({
  auth: {
    provider: "workbuddy",
    methods: [{ label: "网页登录", type: "oauth" }],
  },
});
`;

  it('宽松匹配让插件加载成功，但 providerMismatch 记下真实名字', async () => {
    const dir = await makePlugin('mismatch', MISMATCH_SRC);
    const m = manifest({ runtime: {
      kind: 'esm', entry: 'index.mjs', sha256: sha(MISMATCH_SRC),
      /* 关键：清单写带连字符的形式，而插件自称不带 */
      providers: ['work-buddy'], loginHints: [],
    } } as never);

    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    /**
     * 必须是 ok:true —— 这里**不**把它变成加载失败。
     * 理由：`providerMismatch` 是可修的配置错误（重装或改清单），
     * 而把它报成 load_failed 会让使用者去查代码，方向全错。
     * 而且宽松匹配确实命中了一个真插件，代码是真的能跑的。
     */
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plugin.providerMismatch).toEqual([{ declared: 'work-buddy', actual: ['workbuddy'] }]);
  });

  it('名字一致时不产生假警报', async () => {
    const good = MISMATCH_SRC.replace('provider: "workbuddy"', 'provider: "work-buddy"');
    const dir = await makePlugin('nomismatch', good);
    const m = manifest({ runtime: {
      kind: 'esm', entry: 'index.mjs', sha256: sha(good),
      providers: ['work-buddy'], loginHints: [],
    } } as never);

    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plugin.providerMismatch).toEqual([]);
  });

  it('插件自称数组时，只要包含声明的那个就不算不一致', async () => {
    /**
     * 有些包一个工厂注册多个 provider（`provider: ["a", "b"]`）。
     * 这种情况下 declared 出现在数组里就是对的，不该报。
     */
    const multi = `
export const MultiAuthPlugin = async () => ({
  auth: { provider: ["multi", "multi-cn"], methods: [{ label: "m", type: "oauth" }] },
});
`;
    const dir = await makePlugin('multiarr', multi);
    const m = manifest({ runtime: {
      kind: 'esm', entry: 'index.mjs', sha256: sha(multi),
      providers: ['multi', 'multi-cn'], loginHints: [],
    } } as never);

    const r = await loadRuntimePlugin({ dir, manifest: m, host: host(), acknowledgedCode: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plugin.providerMismatch).toEqual([]);
  });
});
