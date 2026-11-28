/**
 * 每日更新检查的落库与读取（D-62 后续）。
 *
 * ── 这组用例钉的是「结论不会骗人」──
 * 自动检查的价值全在"打开页面就看到的可升级标记"上。三种骗法必须挡住：
 *   ① 读存档时又去联网 —— 那就不是存档，页面每次打开都会变慢；
 *   ② 升级完成后仍显示"可升级" —— 旧结论没失效；
 *   ③ 上游临时 404 把"可升级"抹成"未知" —— 人据此放弃一次安全更新。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  createPgliteDatabase, loadMigrationSql, runMigrations, truncateAllTables,
  listPluginUpdateChecks, type Database, type DatabaseHandle,
} from '@airouter/storage';
import { registerPluginUpdateRoutes } from '../src/plugin-update-routes';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));
const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const ENTRY = 'export const DemoAuthPlugin = () => ({ auth: { provider: "demo" } });\n';
const PKG = '@magpie-community/opencode-demo-auth';
const CHECK = '/api/v1/admin/plugins/updates/check';
const STATUS = '/api/v1/admin/plugins/updates/status';

interface Upstreams {
  /** undefined / null = 上游 404 */
  entry?: string | null;
  npmVersion?: string | null;
}

let root: string;
let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance | null = null;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);
afterAll(async () => { await handle.close(); });
beforeEach(async () => {
  if (app) { await app.close(); app = null; }
  if (root) await rm(root, { recursive: true, force: true });
  root = await mkdtemp(join(tmpdir(), 'upd-daily-'));
  await truncateAllTables(db);
});

/** 带来源的插件清单：比对上游必须有 origin，老插件才走目录反查 */
async function writePlugin(
  id: string,
  opts: { entry?: string; entrySha?: string } = {},
): Promise<void> {
  const entry = opts.entry ?? ENTRY;
  const dir = join(root, 'runtime', id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.mjs'), entry, 'utf8');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id,
    version: '1.0.0',
    permissions: {
      readablePaths: [], allowedOutboundHosts: [],
      mayDecryptSecrets: false, mayReadSystemCredentials: false,
    },
    protocols: ['openai_chat'],
    runtime: {
      kind: 'esm', entry: 'index.mjs',
      sha256: opts.entrySha ?? sha(entry), providers: ['demo'], files: [],
    },
    origin: { package: PKG, channel: 'npm', npmVersion: '1.0.0' },
  }, null, 2), 'utf8');
}

function mockFetch(o: Upstreams, counter: { n: number }): typeof fetch {
  return (async (input: string | URL | Request) => {
    counter.n += 1;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://registry.npmjs.org/') && url.endsWith('/latest')) {
      return o.npmVersion === null
        ? new Response('not found', { status: 404 })
        : new Response(JSON.stringify({ version: o.npmVersion ?? '1.0.0' }), { status: 200 });
    }
    if (url.endsWith('/index.mjs')) {
      return o.entry === null
        ? new Response('not found', { status: 404 })
        : new Response(o.entry ?? ENTRY, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

async function build(upstream: Upstreams, counter = { n: 0 }): Promise<FastifyInstance> {
  const a = Fastify({ logger: false });
  registerPluginUpdateRoutes(a, {
    pluginDir: root,
    database: db,
    /** 调度器单独测，这里不让它自己跑 */
    schedule: false,
    fetchImpl: mockFetch(upstream, counter),
    guard: async (_req, _reply, run) => run(),
    resolvePackage: async () => null,
    requestGapMs: 0,
    retryDelayMs: 0,
  });
  await a.ready();
  app = a;
  return a;
}

describe('检查结论的持久化与读取', () => {
  it('手动检查落库；状态端点只读存档，不联网', async () => {
    await writePlugin('demo');
    const counter = { n: 0 };
    const a = await build({}, counter);

    const checked = await a.inject({ method: 'POST', url: CHECK });
    expect(checked.json().results[0].verdict).toBe('up_to_date');
    const afterCheck = counter.n;
    expect(afterCheck).toBeGreaterThan(0);

    const status = await a.inject({ method: 'GET', url: STATUS });
    expect(status.statusCode).toBe(200);
    const body = status.json();
    expect(body.total).toBe(1);
    expect(body.updatesAvailable).toBe(0);
    expect(body.results[0].pluginId).toBe('demo');
    expect(body.checkedAt).not.toBeNull();
    /** 核心断言：读存档一次上游请求都没发 */
    expect(counter.n).toBe(afterCheck);
  });

  it('上游有更新时，存档里标记可升级', async () => {
    await writePlugin('demo');
    const a = await build({ entry: `${ENTRY}// 上游改了\n` });
    await a.inject({ method: 'POST', url: CHECK });
    const body = (await a.inject({ method: 'GET', url: STATUS })).json();
    expect(body.updatesAvailable).toBe(1);
    expect(body.results[0].verdict).toBe('update_available');
  });

  it('升级换了入口哈希 → 旧的可升级标记立即作废', async () => {
    await writePlugin('demo');
    const a = await build({ entry: `${ENTRY}// 上游改了\n` });
    await a.inject({ method: 'POST', url: CHECK });
    expect((await a.inject({ method: 'GET', url: STATUS })).json().updatesAvailable).toBe(1);
    await app!.close();
    app = null;

    /* 模拟覆盖升级：入口与清单哈希一起变 */
    await writePlugin('demo', { entry: `${ENTRY}// 已升级\n` });
    const a2 = await build({});
    const body = (await a2.inject({ method: 'GET', url: STATUS })).json();
    expect(body.results).toHaveLength(0);
    expect(body.updatesAvailable).toBe(0);
    expect(await listPluginUpdateChecks(db)).toHaveLength(0);
  });

  it('上游临时取不到 → 保留上次的有效结论，不抹成未知', async () => {
    await writePlugin('demo');
    const a = await build({ entry: `${ENTRY}// 上游改了\n` });
    await a.inject({ method: 'POST', url: CHECK });
    expect((await a.inject({ method: 'GET', url: STATUS })).json().updatesAvailable).toBe(1);
    await app!.close();
    app = null;

    /* 上游 404 → unknown，不写库 */
    const a2 = await build({ entry: null });
    const fresh = (await a2.inject({
      method: 'POST', url: CHECK, payload: { refresh: true },
    })).json();
    expect(fresh.results[0].verdict).toBe('unknown');
    const body = (await a2.inject({ method: 'GET', url: STATUS })).json();
    expect(body.results[0].verdict).toBe('update_available');
  });

  it('插件已卸载 → 清掉残留结论', async () => {
    await writePlugin('demo');
    const a = await build({});
    await a.inject({ method: 'POST', url: CHECK });
    expect(await listPluginUpdateChecks(db)).toHaveLength(1);

    await rm(join(root, 'runtime', 'demo'), { recursive: true, force: true });
    const body = (await a.inject({ method: 'GET', url: STATUS })).json();
    expect(body.results).toHaveLength(0);
    expect(await listPluginUpdateChecks(db)).toHaveLength(0);
  });
});
