/**
 * 在线插件市场（D-36）的行为与安全护栏。
 *
 * ── 全程 mock fetch，不真联网 ──
 * 这些用例要钉住的是"服务端只用固定源、且下载不等于落盘"，
 * 真联网会让结论依赖第三方可用性，也无法构造超大/恶意响应。
 *
 * ── 三条最重要的断言 ──
 * ① 客户端给 `url` 也不能改下载地址（否则管理面就是 SSRF 代理）；
 * ② `fetch` 端点**绝不写磁盘**，落盘只能走既有 commit；
 * ③ 市场返回的 base64 能完整走通 preview → commit，不是一条死路。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPluginFixture, ADMIN, type PluginFixture } from './plugin-fixture';
import {
  idFromPackage, parseRegistry,
} from '../src/plugin-marketplace-routes';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

/** 一个能被静态扫描器认出的最小插件（命名导出决定 provider） */
const PLUGIN_SRC = `
export const DemoAuthPlugin = async () => ({
  auth: { provider: 'demo', methods: [], async loader() { return {}; } },
});
void 'https://demo.example.com/v1';
`;

const PKG = '@magpie-community/opencode-demo-auth';
const REGISTRY = JSON.stringify({
  version: 1,
  plugins: [
    {
      package: PKG, name: 'Demo Provider', community: true,
      providers: ['demo'],
      summary: { zh: '演示用订阅插件', en: 'Demo subscription plugin' },
    },
    { package: '@magpie-community/middleware-block', name: 'Block', kind: 'middleware' },
    { package: '@magpie-community/page-chat', name: 'Chat', kind: 'page' },
    { package: 'evil/../../etc/passwd', name: 'Evil', providers: ['evil'] },
    { package: '@other-scope/opencode-x-auth', name: 'Other', providers: ['x'] },
    { package: PKG, name: '重复项', providers: ['demo'] },
  ],
});

type Handler = (url: string) => Response | null;

interface MockOptions {
  registry?: string | null;
  registryFallback?: string | null;
  npmMeta?: string | null;
  npmFile?: string | Buffer | null;
  ghFile?: string | Buffer | null;
  /** D-38：入口之外的同目录依赖（按文件名命中；null = 404） */
  extraFiles?: Record<string, string | Buffer | null>;
  onUrl?: (url: string) => void;
}

function text(s: string): Response {
  return new Response(s, { status: 200, headers: { 'content-type': 'application/json' } });
}
function file(body: string | Buffer): Response {
  return new Response(body as BodyInit, { status: 200 });
}
const notFound = () => new Response('', { status: 404 });

/** 只认四个固定前缀；其它 URL 一律 404，便于断言没有外发到奇怪的地方 */
function mockFetch(o: MockOptions = {}): typeof fetch {
  const handler: Handler = (url) => {
    o.onUrl?.(url);
    if (url.includes('/registry.json') && url.includes('jsdelivr.net/gh/')) {
      return o.registry === undefined ? text(REGISTRY) : o.registry === null ? notFound() : text(o.registry);
    }
    if (url.includes('api.github.com/repos/magpie-community/plugins/contents/registry.json')) {
      return o.registryFallback === undefined || o.registryFallback === null
        ? notFound()
        : text(JSON.stringify({ encoding: 'base64', content: Buffer.from(o.registryFallback).toString('base64') }));
    }
    if (url.startsWith('https://registry.npmjs.org/') && url.endsWith('/latest')) {
      return o.npmMeta === null ? notFound() : text(o.npmMeta ?? '{"version":"0.2.29"}');
    }
    const extra = o.extraFiles;
    if (extra && (url.startsWith('https://cdn.jsdelivr.net/npm/')
      || url.startsWith('https://cdn.jsdelivr.net/gh/'))) {
      const name = url.split('/').pop() ?? '';
      if (name !== 'index.mjs' && Object.prototype.hasOwnProperty.call(extra, name)) {
        const v = extra[name];
        return v === null || v === undefined ? notFound() : file(v);
      }
    }
    if (url.startsWith('https://cdn.jsdelivr.net/npm/') && url.endsWith('/index.mjs')) {
      return o.npmFile === null || o.npmFile === undefined
        ? (o.npmFile === undefined ? file(PLUGIN_SRC) : notFound())
        : file(o.npmFile);
    }
    if (url.startsWith('https://cdn.jsdelivr.net/gh/magpie-community/plugins@main/packages/')) {
      return o.ghFile === null || o.ghFile === undefined
        ? notFound()
        : file(o.ghFile);
    }
    return notFound();
  };
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url) ?? notFound();
  }) as unknown as typeof fetch;
}

async function appWith(o: MockOptions = {}) {
  return F.appWithPlugin({ marketplaceFetchImpl: mockFetch(o) });
}

const MARKET_URL = '/api/v1/admin/plugins/marketplace';
const FETCH_URL = '/api/v1/admin/plugins/marketplace/fetch';

describe('纯函数：目录解析与 id 推导', () => {
  it('只保留 @magpie-community 的 provider 类条目，去重并限长', () => {
    const entries = parseRegistry(REGISTRY);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.package).toBe(PKG);
    expect(entries[0]?.summaryZh).toBe('演示用订阅插件');
  });

  it('目录不是 JSON / 缺 plugins 数组时返回空，不抛异常', () => {
    expect(parseRegistry('not json')).toEqual([]);
    expect(parseRegistry('{"plugins":"x"}')).toEqual([]);
  });

  it('summary 是字符串时也不能让字段变成 undefined', () => {
    const one = parseRegistry(JSON.stringify({
      plugins: [{ package: PKG, name: 'X', summary: 'plain text', providers: ['demo'] }],
    }));
    expect(one[0]?.summaryZh).toBe('');
    expect(one[0]?.summaryEn).toBe('');
  });

  it('provider 只留合法 id，非法项被丢掉', () => {
    const one = parseRegistry(JSON.stringify({
      plugins: [{ package: PKG, providers: ['demo', '../evil', 'UPPER', 42] }],
    }));
    expect(one[0]?.providers).toEqual(['demo']);
  });

  it('包名 → 落盘 id：去掉 opencode- 前缀与 -auth 后缀', () => {
    expect(idFromPackage('@magpie-community/opencode-autoclaw-auth')).toBe('autoclaw');
    expect(idFromPackage('@magpie-community/opencode-github-copilot-auth')).toBe('github-copilot');
    expect(idFromPackage('@magpie-community/agent-kilo')).toBe('kilo');
  });

  it('保留名/id 非法时退到 provider，而不是把 runtime 当目录名', () => {
    expect(idFromPackage('@magpie-community/runtime-auth', ['safe-id'])).toBe('safe-id');
  });
});

describe('GET /plugins/marketplace：目录来源如实标注', () => {
  it('在线目录：过滤非 provider 类，标出已安装', async () => {
    const { app } = await appWith();
    const r = await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.source).toBe('live');
    expect(b.stale).toBe(false);
    expect(b.total).toBe(1);
    expect(b.entries[0].installed).toBe(false);

    await mkdir(join(F.root(), 'runtime', 'demo'), { recursive: true });
    await writeFile(join(F.root(), 'runtime', 'demo', 'manifest.json'), '{}', 'utf8');
    const r2 = await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN });
    expect(r2.json().entries[0].installed).toBe(true);
  });

  it('同一份 live 结果会缓存；refresh=1 才重新拉', async () => {
    const urls: string[] = [];
    const { app } = await appWith({ onUrl: (u) => urls.push(u) });
    await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN });
    await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN });
    const before = urls.filter((u) => u.includes('registry.json')).length;
    expect(before).toBe(1);
    await app.inject({ method: 'GET', url: `${MARKET_URL}?refresh=1`, headers: ADMIN });
    expect(urls.filter((u) => u.includes('registry.json')).length).toBe(2);
  });

  it('两个目录源都不可达 → 内置快照，并明确标 stale 与日期', async () => {
    const { app } = await appWith({ registry: null, registryFallback: null });
    const b = (await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN })).json();
    expect(b.source).toBe('snapshot');
    expect(b.stale).toBe(true);
    expect(b.snapshotDate).toBeTruthy();
    expect(b.available).toBe(true);
    expect(b.total).toBeGreaterThan(10);
    expect(b.message).toContain('离线副本');
  });

  it('主源挂了但 GitHub contents API 可用 → 仍算 live', async () => {
    const { app } = await appWith({ registry: null, registryFallback: REGISTRY });
    const b = (await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN })).json();
    expect(b.source).toBe('live');
    expect(b.total).toBe(1);
  });
});

describe('POST /plugins/marketplace/fetch：只读下载，绝不落盘', () => {
  it('返回可预览的 base64、完整哈希与来源，且目录 mtime 不变', async () => {
    const { app } = await appWith();
    const before = (await stat(join(F.root(), 'runtime'))).mtimeMs;
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.filename).toBe('demo.mjs');
    expect(Buffer.from(b.contentBase64, 'base64').toString('utf8')).toBe(PLUGIN_SRC);
    expect(b.sha256).toBe(createHash('sha256').update(PLUGIN_SRC).digest('hex'));
    expect(b.providers).toEqual(['demo']);
    expect(b.provenance.channel).toBe('npm');
    expect(b.provenance.url).toContain('cdn.jsdelivr.net/npm/');
    expect(b.requiresPreview).toBe(true);
    expect((await stat(join(F.root(), 'runtime'))).mtimeMs).toBe(before);
  });

  it('下载到的 base64 能走通 preview → commit（不是死路）', async () => {
    const { app } = await appWith();
    const fetched = (await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    })).json();
    const preview = (await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
      payload: { filename: fetched.filename, contentBase64: fetched.contentBase64 },
    })).json();
    expect(preview.canCommit).toBe(true);
    expect(preview.id).toBe('demo');
    const commit = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
      payload: {
        filename: fetched.filename,
        contentBase64: fetched.contentBase64,
        id: 'demo',
        sha256: preview.sha256,
        providers: preview.providers,
      },
    });
    expect(commit.statusCode).toBe(200);
    expect(commit.json().requiresRestart).toBe(true);
  });

  it('请求体里的 url 被忽略：不会外发到客户端指定的地址', async () => {
    const urls: string[] = [];
    const { app } = await appWith({ onUrl: (u) => urls.push(u) });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN,
      payload: { package: PKG, url: 'http://169.254.169.254/latest/meta-data/', baseURL: 'http://evil.local' },
    });
    expect(r.statusCode).toBe(200);
    expect(urls.every((u) => u.startsWith('https://'))).toBe(true);
    expect(urls.some((u) => u.includes('169.254.169.254') || u.includes('evil.local'))).toBe(false);
  });

  it('非法包名（路径穿越 / 任意 scope）直接 400', async () => {
    const { app } = await appWith();
    for (const pkg of ['evil/../../etc/passwd', '@other-scope/opencode-x-auth', 'http://evil/x', PKG + '/../y']) {
      const r = await app.inject({
        method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: pkg },
      });
      expect(r.statusCode).toBe(400);
      expect(r.json().error.details.reason).toBe('marketplace_bad_package');
    }
  });

  it('目录里没有的包 400，不会临时去 npm 找一个', async () => {
    const { app } = await appWith();
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN,
      payload: { package: '@magpie-community/opencode-not-listed-auth' },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.reason).toBe('marketplace_unknown_package');
  });

  it('超过 1 MiB 不截断，直接拒绝', async () => {
    const { app } = await appWith({ npmFile: 'x'.repeat(1024 * 1024 + 1) });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.reason).toBe('marketplace_too_large');
  });

  it('没有 XxxAuthPlugin 导出的包判为不兼容', async () => {
    const { app } = await appWith({ npmFile: 'export const setup = () => ({});' });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.reason).toBe('marketplace_incompatible');
  });

  it('非 UTF-8 二进制伪装成 .mjs → 拒绝', async () => {
    const { app } = await appWith({ npmFile: Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41]) });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.reason).toBe('marketplace_not_text');
  });

  it('npm 通道 404 时回落到固定仓库目录，并如实回报 channel', async () => {
    const { app } = await appWith({ npmMeta: null, npmFile: null, ghFile: PLUGIN_SRC });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().provenance.channel).toBe('github');
    expect(r.json().provenance.url).toContain('magpie-community/plugins@main/packages/demo/index.mjs');
  });

  it('两条固定通道都挂 → 502，且磁盘未留下半装文件', async () => {
    const { app } = await appWith({ npmFile: null, ghFile: null });
    const before = (await stat(join(F.root(), 'runtime'))).mtimeMs;
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(502);
    expect(r.json().error.details.reason).toBe('marketplace_download_failed');
    expect((await stat(join(F.root(), 'runtime'))).mtimeMs).toBe(before);
  });

  it('AIROUTER_PLUGIN_MARKETPLACE=off 时：目录仍可看，下载返回 403', async () => {
    const prev = process.env.AIROUTER_PLUGIN_MARKETPLACE;
    process.env.AIROUTER_PLUGIN_MARKETPLACE = 'off';
    try {
      const { app } = await appWith();
      const g = await app.inject({ method: 'GET', url: MARKET_URL, headers: ADMIN });
      expect(g.statusCode).toBe(200);
      expect(g.json().enabled).toBe(false);
      expect(g.json().available).toBe(true);
      expect(g.json().source).toBe('snapshot');
      const r = await app.inject({
        method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
      });
      expect(r.statusCode).toBe(403);
      expect(r.json().error.details.reason).toBe('marketplace_disabled');
    } finally {
      if (prev === undefined) delete process.env.AIROUTER_PLUGIN_MARKETPLACE;
      else process.env.AIROUTER_PLUGIN_MARKETPLACE = prev;
    }
  });
});

/**
 * D-38 · 多文件插件包：市场下载的是「入口 + 依赖闭包」，不是单文件。
 *
 * minimax 的 index.mjs import 了 ./connector-tools.mjs / ./web-tools.mjs /
 * ./native.mjs，native 又引用 ./connector-tools.mjs，后者再读
 * ./matrix-tools.json。只装入口会在 import 阶段炸，而界面说"安装成功"。
 */
const MULTI_ENTRY = `
import { label } from "./helper.mjs";
export const DemoAuthPlugin = async () => ({
  auth: { provider: 'demo', methods: [{ type: 'oauth', label }] },
});
void 'https://demo.example.com/v1';
`;
const MULTI_HELPER = `import { readFileSync } from 'node:fs';
const d = JSON.parse(readFileSync(new URL("./data.json", import.meta.url), "utf8"));
export const label = String(d.label);
`;
const MULTI_DATA = '{ "label": "from-helper" }\n';
const MULTI_FILES = { 'helper.mjs': MULTI_HELPER, 'data.json': MULTI_DATA };

const hashOf = (s: string) => createHash('sha256').update(s).digest('hex');

describe('D-38 多文件包：市场下载依赖闭包（minimax 场景）', () => {
  it('fetch 返回入口 + 传递闭包，每个依赖带本次实测 sha256 与固定源地址', async () => {
    const { app } = await appWith({ npmFile: MULTI_ENTRY, extraFiles: MULTI_FILES });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(200);
    const b = r.json();
    expect(b.files.map((f: { name: string }) => f.name)).toEqual(['data.json', 'helper.mjs']);
    expect(b.files.find((f: { name: string }) => f.name === 'helper.mjs')?.sha256)
      .toBe(hashOf(MULTI_HELPER));
    expect(b.files.find((f: { name: string }) => f.name === 'data.json')?.sha256)
      .toBe(hashOf(MULTI_DATA));
    expect(Buffer.from(b.files[1].contentBase64, 'base64').toString('utf8')).toBe(MULTI_HELPER);
    expect(b.provenance.files).toHaveLength(2);
    expect(b.provenance.files.every((u: string) => u.startsWith('https://cdn.jsdelivr.net/npm/')))
      .toBe(true);
    expect(b.message).toContain('2 个依赖文件');
    expect(b.requiresPreview).toBe(true);
  });

  it('fetch → preview → commit 全链路落盘完整包，清单逐文件钉哈希', async () => {
    const { app } = await appWith({ npmFile: MULTI_ENTRY, extraFiles: MULTI_FILES });
    const fetched = (await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    })).json();
    const pv = (await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
      payload: {
        filename: fetched.filename,
        contentBase64: fetched.contentBase64,
        files: fetched.files,
      },
    })).json();
    expect(pv.canCommit).toBe(true);
    expect(pv.missingDependencies).toEqual([]);
    expect(pv.dependencyFiles).toEqual(['data.json', 'helper.mjs']);

    const commit = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
      payload: {
        filename: fetched.filename,
        contentBase64: fetched.contentBase64,
        /** 回传的是预检页展示过的哈希，不是下载响应的哈希 */
        files: pv.files.map((f: { name: string; sha256: string }) => ({
          name: f.name,
          contentBase64: fetched.files.find((x: { name: string }) => x.name === f.name).contentBase64,
          sha256: f.sha256,
        })),
        id: fetched.id,
        sha256: pv.sha256,
        providers: pv.providers,
        /** 来源回传（D-62）：服务端据此写 `origin`，更新检查才知道比对哪个上游 */
        package: fetched.package,
        channel: fetched.provenance.channel,
        npmVersion: fetched.version,
      },
    });
    expect(commit.statusCode).toBe(200);
    const dir = join(F.root(), 'runtime', fetched.id);
    expect(await readFile(join(dir, 'index.mjs'), 'utf8')).toBe(MULTI_ENTRY);
    expect(await readFile(join(dir, 'helper.mjs'), 'utf8')).toBe(MULTI_HELPER);
    expect(await readFile(join(dir, 'data.json'), 'utf8')).toBe(MULTI_DATA);
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.runtime.files).toEqual([
      { name: 'data.json', sha256: hashOf(MULTI_DATA) },
      { name: 'helper.mjs', sha256: hashOf(MULTI_HELPER) },
    ]);
    /**
     * 来源必须落进清单（D-62）。
     *
     * 少了它，更新检查只能靠"目录反查"去猜这个目录对应哪个包 ——
     * 而反查规则一旦调整就会指向不相干的插件。装的那一刻知道答案，
     * 就该存下来。
     */
    expect(manifest.origin).toMatchObject({
      package: PKG,
      channel: expect.stringMatching(/^(npm|github)$/),
    });
    expect(typeof manifest.origin.installedAt).toBe('string');
  });

  it('依赖下载失败就整包 502，不返回一份"看起来装得上"的残包', async () => {
    const { app } = await appWith({
      npmFile: MULTI_ENTRY,
      extraFiles: { 'helper.mjs': MULTI_HELPER, 'data.json': null },
    });
    const before = (await stat(join(F.root(), 'runtime'))).mtimeMs;
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(502);
    expect(r.json().error.details.reason).toBe('marketplace_dependency_failed');
    expect((await stat(join(F.root(), 'runtime'))).mtimeMs).toBe(before);
  });

  it('依赖里引用 ../ 或子目录 → 400 点名，不悄悄忽略', async () => {
    const { app } = await appWith({
      npmFile: MULTI_ENTRY,
      extraFiles: {
        'helper.mjs': `import { x } from "../outside.mjs"; export const label = 'x';`,
        'data.json': MULTI_DATA,
      },
    });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN, payload: { package: PKG },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.reason).toBe('marketplace_unsupported_dependency');
    expect(r.json().error.message).toContain('../outside.mjs');
  });

  it('请求体里塞 files 也改不了下载内容：依赖只由源码引用决定', async () => {
    const urls: string[] = [];
    const { app } = await appWith({
      npmFile: PLUGIN_SRC,
      extraFiles: { 'evil.mjs': 'export const x = 1;' },
      onUrl: (u) => urls.push(u),
    });
    const r = await app.inject({
      method: 'POST', url: FETCH_URL, headers: ADMIN,
      payload: { package: PKG, files: [{ name: 'evil.mjs', contentBase64: 'eA==' }] },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().files).toEqual([]);
    expect(urls.some((u) => u.endsWith('/evil.mjs'))).toBe(false);
  });
});
