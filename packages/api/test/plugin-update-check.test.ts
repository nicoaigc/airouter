/**
 * 插件更新检查（D-62）。
 *
 * ── 这些用例要钉住的不是"能不能检查"，而是**什么时候不许说"最新"** ──
 * 更新检查最危险的失败方式不是报错，而是**乐观地报"已是最新"**：
 * 人会据此放弃一次本该做的安全更新，而界面看起来完全正常。
 * 所以下面大量断言集中在 `unknown` 的各个触发条件上。
 *
 * ── 全程 mock fetch，不真联网 ──
 * 结论若依赖第三方 CDN 的可用性，测试会时红时绿，而"绿"也说明不了实现正确。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerPluginUpdateRoutes } from '../src/plugin-update-routes';

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** 一个能被当作插件入口的最小源码（内容只要稳定即可，检查不解析代码） */
const ENTRY = 'export const DemoAuthPlugin = () => ({ auth: { provider: "demo" } });\n';
const DEP = 'export const helper = () => 42;\n';

let root: string;
let app: FastifyInstance | null = null;

interface Upstreams {
  /** 入口内容；undefined = 404 */
  entry?: string | null;
  /** 依赖名 → 内容；undefined 表示该依赖一律 404 */
  deps?: Record<string, string | null>;
  /** npm /latest 是否给版本号 */
  npmVersion?: string | null;
}

/** 构造一个只认固定 URL 形状的 fetch 替身 */
function mockFetch(o: Upstreams = {}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://registry.npmjs.org/') && url.endsWith('/latest')) {
      return o.npmVersion === null
        ? new Response('not found', { status: 404 })
        : new Response(JSON.stringify({ version: o.npmVersion ?? '1.0.0' }), { status: 200 });
    }
    const name = url.split('/').pop() ?? '';
    if (name === 'index.mjs') {
      const v = o.entry;
      return v === null
        ? new Response('not found', { status: 404 })
        : new Response(v ?? ENTRY, { status: 200 });
    }
    const deps = o.deps ?? {};
    if (Object.prototype.hasOwnProperty.call(deps, name)) {
      const v = deps[name];
      return v === null
        ? new Response('not found', { status: 404 })
        : new Response(v as string, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

/**
 * 写一个插件目录（清单 + 入口 + 可选依赖）。
 *
 * ⚠️ 落盘位置必须是 `<pluginDir>/runtime/<id>` —— `runtimeRootOf` 会追加
 * `runtime/` 子目录。写到 `pluginDir` 根下会让 `listInstalledIds` 返回空，
 * 表现是所有用例都得到 `results: []`，看着像"端点没实现"。
 */
async function writePlugin(
  id: string,
  opts: {
    entry?: string;
    deps?: Record<string, string>;
    origin?: { package: string; npmVersion?: string | null } | null;
    /** 覆盖清单里的入口哈希（模拟"本地被改过"） */
    entrySha?: string;
    /** 清单里写简写哈希（前 16 位），模拟老清单 */
    shortHash?: boolean;
  } = {},
): Promise<void> {
  const entry = opts.entry ?? ENTRY;
  const deps = opts.deps ?? {};
  const full = opts.entrySha ?? sha(entry);
  const dir = join(root, 'runtime', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.mjs'), entry, 'utf8');
  for (const [name, content] of Object.entries(deps)) {
    await writeFile(join(dir, name), content, 'utf8');
  }
  const manifest = {
    id,
    version: '1.0.0',
    permissions: { readablePaths: [], allowedOutboundHosts: [], mayDecryptSecrets: false, mayReadSystemCredentials: false },
    protocols: ['openai_chat'],
    runtime: {
      kind: 'esm',
      entry: 'index.mjs',
      sha256: opts.shortHash ? full.slice(0, 16) : full,
      providers: ['demo'],
      files: Object.entries(deps).map(([name, content]) => ({ name, sha256: sha(content) })),
    },
    ...(opts.origin === undefined || opts.origin === null
      ? {}
      : {
          origin: {
            package: opts.origin.package,
            channel: 'npm',
            npmVersion: opts.origin.npmVersion ?? '1.0.0',
          },
        }),
  };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

async function build(upstream: Upstreams): Promise<FastifyInstance> {
  const a = Fastify({ logger: false });
  registerPluginUpdateRoutes(a, {
    pluginDir: root,
    fetchImpl: mockFetch(upstream),
    guard: async (_req, _reply, run) => run(),
    resolvePackage: async () => null,
    /** 测试里不要真实节流：那 120ms × N 只让用例变慢，不影响断言 */
    requestGapMs: 0,
    retryDelayMs: 0,
  });
  await a.ready();
  app = a;
  return a;
}

const CHECK = '/api/v1/admin/plugins/updates/check';

beforeEach(async () => {
  if (app) { await app.close(); app = null; }
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(join(tmpdir(), 'upd-'));
});

describe('更新结论：只在证据充分时才给确定答案', () => {
  it('上游逐字一致 → up_to_date', async () => {
    await writePlugin('demo', { origin: { package: '@magpie-community/opencode-demo-auth' } });
    const a = await build({});
    const r = await a.inject({ method: 'POST', url: CHECK });
    expect(r.statusCode).toBe(200);
    const info = r.json().results[0];
    expect(info.verdict).toBe('up_to_date');
    expect(info.files).toHaveLength(1);
    expect(info.files[0].changed).toBe(false);
  });

  it('入口变了 → update_available，且指明是哪个文件', async () => {
    await writePlugin('demo', { origin: { package: '@magpie-community/opencode-demo-auth' } });
    const a = await build({ entry: `${ENTRY}// 上游新增一行\n` });
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('update_available');
    expect(info.files.filter((f: { changed: boolean }) => f.changed).map((f: { name: string }) => f.name))
      .toEqual(['index.mjs']);
  });

  /**
   * 最关键的一条：依赖单独变化也必须报出来。
   *
   * 只比入口会漏掉"入口没动、helper.mjs 被改"的情况 —— 而那是**更**值得警觉的
   * 信号：改入口通常意味着作者在加功能，改一个从没被单独审过的依赖则可能
   * 只是顺手塞了东西。
   */
  it('只有依赖变了（入口没动）也要报 update_available', async () => {
    await writePlugin('demo', {
      origin: { package: '@magpie-community/opencode-demo-auth' },
      deps: { 'helper.mjs': DEP },
    });
    const a = await build({ deps: { 'helper.mjs': `${DEP}// 上游改了依赖\n` } });
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('update_available');
    expect(info.files.filter((f: { changed: boolean }) => f.changed).map((f: { name: string }) => f.name))
      .toEqual(['helper.mjs']);
    /** 入口确实没变，不能连它一起标红 */
    expect(info.files.find((f: { name: string }) => f.name === 'index.mjs').changed).toBe(false);
  });

  /** 上游取不到 ≠ 已是最新。这条是整组用例里最重要的一条。 */
  it('上游 404 → unknown，绝不能说成 up_to_date', async () => {
    await writePlugin('demo', { origin: { package: '@magpie-community/opencode-demo-auth' } });
    const a = await build({ entry: null });
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('unknown');
    expect(info.message).toContain('无法判定');
    expect(info.verdict).not.toBe('up_to_date');
  });

  it('依赖取不到 → unknown，不把"缺文件"当成"没变化"', async () => {
    await writePlugin('demo', {
      origin: { package: '@magpie-community/opencode-demo-auth' },
      deps: { 'helper.mjs': DEP },
    });
    const a = await build({ deps: { 'helper.mjs': null } });
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('unknown');
    expect(info.message).toContain('helper.mjs');
  });

  it('没有来源记录且反查不到 → unknown，并说明原因', async () => {
    await writePlugin('demo');
    const a = await build({});
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('unknown');
    expect(info.package).toBeNull();
    expect(info.message).toContain('不是从插件市场安装');
  });

  /**
   * 本地被改过要单独成一类。
   *
   * 它和"上游有更新"的决策完全不同：后者只需决定要不要跟上游，
   * 前者要人先决定**自己那处改动要不要保留**。合并会让覆盖安装
   * 静默抹掉人手改的东西。
   */
  it('本地入口被改过 → local_modified，优先于上游比对', async () => {
    await writePlugin('demo', {
      origin: { package: '@magpie-community/opencode-demo-auth' },
      entry: `${ENTRY}// 我本机改的\n`,
      /** 清单里记的是原始内容的哈希，磁盘已经是改过的版本 */
      entrySha: sha(ENTRY),
    });
    const a = await build({});
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('local_modified');
    expect(info.message).toContain('覆盖安装');
  });
});

describe('端到端：装上之后的来源能被检查直接认出', () => {
  /**
   * 这条串起"安装写入 origin"与"检查读取 origin"两半。
   *
   * 两侧各自单测都能过，但字段名拼错（`origin.package` vs `origin.pkg`）时
   * 单测各自看不见 —— 只有跑一遍完整链路才会暴露。而症状是
   * "每个插件都显示按目录反查"，看起来像优化没做好，实际是写入丢了。
   */
  it('安装时回传 package → 清单写入 origin → 检查走 manifest 来源', async () => {
    const { mkdir: mk, writeFile: wf } = await import('node:fs/promises');
    const dir = join(root, 'runtime', 'pkgdemo');
    await mk(dir, { recursive: true });
    await wf(join(dir, 'index.mjs'), ENTRY, 'utf8');
    await wf(join(dir, 'manifest.json'), JSON.stringify({
      id: 'pkgdemo',
      version: '2.1.0',
      permissions: { readablePaths: [], allowedOutboundHosts: [], mayDecryptSecrets: false, mayReadSystemCredentials: false },
      protocols: ['openai_chat'],
      /** 这一块由安装端写入；这里直接构造它与 `parseOrigin` 的输出同构 */
      origin: {
        package: '@magpie-community/opencode-pkgdemo-auth',
        channel: 'npm',
        npmVersion: '2.1.0',
        installedAt: '2026-11-14T00:00:00.000Z',
      },
      runtime: { kind: 'esm', entry: 'index.mjs', sha256: sha(ENTRY), providers: ['demo'], files: [] },
    }, null, 2), 'utf8');

    const a = await build({});
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.packageSource).toBe('manifest');
    expect(info.package).toBe('@magpie-community/opencode-pkgdemo-auth');
    expect(info.installedVersion).toBe('2.1.0');
    expect(info.verdict).toBe('up_to_date');
  });
});

describe('哈希比对的边界', () => {
  /**
   * 老清单可能只写前 16 位（schema 允许 `min(16)`）。
   * 用全等比对会把这类合法清单判成"永远有更新"——
   * 而"每次都说有更新"等于没有提示。
   */
  it('清单写的是前 16 位哈希时，上游一致仍判 up_to_date', async () => {
    await writePlugin('demo', {
      origin: { package: '@magpie-community/opencode-demo-auth' },
      shortHash: true,
    });
    const a = await build({});
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.verdict).toBe('up_to_date');
  });

  it('版本号相同但内容不同，仍然报 update_available', async () => {
    /**
     * 真实案例：astudio 本地 1.0.0、上游也是 1.0.0，内容差 1000 行。
     * 这条钉住"判定不依赖版本号"——否则版本号被手改过就完全失灵。
     */
    await writePlugin('demo', {
      origin: { package: '@magpie-community/opencode-demo-auth', npmVersion: '1.0.0' },
    });
    const a = await build({ entry: `${ENTRY}// 同版本号但内容变了\n`, npmVersion: '1.0.0' });
    const info = (await a.inject({ method: 'POST', url: CHECK })).json().results[0];
    expect(info.installedVersion).toBe('1.0.0');
    expect(info.upstreamVersion).toBe('1.0.0');
    expect(info.verdict).toBe('update_available');
  });
});

describe('请求边界', () => {
  /**
   * 上游请求必须**串行**。
   *
   * ── 这条测的是一个真实踩过的坑 ──
   * 初版按 4 路并发，实测 7 个插件里 5 个报"取不到"，
   * 而同一个 URL 用 curl 串行请求全是 200 —— jsDelivr 对短时并发限流。
   * 失败方向特别糟：`unknown` 看起来像"这些插件都没法检查"，
   * 而那时恰恰是最该看到结论的时候。
   *
   * 断言方式：记录同时在飞的请求数峰值，必须恒为 1。
   */
  it('上游请求严格串行（并发会被限流，进而误报成"取不到"）', async () => {
    await writePlugin('a', { origin: { package: '@magpie-community/opencode-a-auth' } });
    await writePlugin('b', { origin: { package: '@magpie-community/opencode-b-auth' } });
    await writePlugin('c', { origin: { package: '@magpie-community/opencode-c-auth' } });

    let inFlight = 0;
    let peak = 0;
    const a = Fastify({ logger: false });
    registerPluginUpdateRoutes(a, {
      pluginDir: root,
      guard: async (_r, _p, run) => run(),
      /** 故意的：不加任何延迟也要串行 —— 串行是结构保证，不靠 sleep 凑 */
      requestGapMs: 0,
      retryDelayMs: 0,
      fetchImpl: (async (input: string | URL | Request) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        const url = typeof input === 'string' ? input : String(input);
        return url.endsWith('/latest')
          ? new Response(JSON.stringify({ version: '1.0.0' }), { status: 200 })
          : new Response(ENTRY, { status: 200 });
      }) as typeof fetch,
    });
    await a.ready();
    const r = await a.inject({ method: 'POST', url: CHECK });
    expect(r.statusCode).toBe(200);
    expect(r.json().total).toBe(3);
    expect(peak).toBe(1);
    await a.close();
  });

  it('只检查已安装的 id —— 传一个未安装的 id 不会去探测它的上游', async () => {
    await writePlugin('demo', { origin: { package: '@magpie-community/opencode-demo-auth' } });
    const probe = vi.fn();
    const a = Fastify({ logger: false });
    registerPluginUpdateRoutes(a, {
      pluginDir: root,
      guard: async (_r, _p, run) => run(),
      fetchImpl: ((input: string | URL | Request) => {
        probe(typeof input === 'string' ? input : String(input));
        return Promise.resolve(new Response(ENTRY, { status: 200 }));
      }) as typeof fetch,
    });
    await a.ready();
    const r = await a.inject({
      method: 'POST',
      url: CHECK,
      payload: { ids: ['demo', 'not-installed-at-all'] },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().results.map((x: { pluginId: string }) => x.pluginId)).toEqual(['demo']);
    expect(probe.mock.calls.every((c) => !String(c[0]).includes('not-installed-at-all'))).toBe(true);
    await a.close();
  });

  it('市场关闭时 403 —— 无法访问上游就不能假装检查过', async () => {
    await writePlugin('demo');
    const a = Fastify({ logger: false });
    registerPluginUpdateRoutes(a, {
      pluginDir: root,
      guard: async (_r, _p, run) => run(),
      fetchImpl: mockFetch({}),
      enabled: false,
      requestGapMs: 0,
      retryDelayMs: 0,
    });
    await a.ready();
    const r = await a.inject({ method: 'POST', url: CHECK });
    expect(r.statusCode).toBe(403);
    await a.close();
  });

  it('检查是只读的：不写盘、不改清单', async () => {
    await writePlugin('demo', { origin: { package: '@magpie-community/opencode-demo-auth' } });
    const before = await (await import('node:fs/promises')).readFile(
      join(root, 'runtime', 'demo', 'manifest.json'), 'utf8',
    );
    const a = await build({ entry: `${ENTRY}// 上游变了\n` });
    await a.inject({ method: 'POST', url: CHECK });
    const after = await (await import('node:fs/promises')).readFile(
      join(root, 'runtime', 'demo', 'manifest.json'), 'utf8',
    );
    expect(after).toBe(before);
  });
});
