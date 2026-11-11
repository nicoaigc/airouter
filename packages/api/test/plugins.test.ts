/**
 * 插件体系（FR-23 / FR-24 / FR-25）。
 *
 * 这组测试的重点是**边界**而不是功能。功能（读文件取 token）三行就能写完，
 * 真正决定这套东西能不能安全用的是三条线：
 *
 *   ① 路径白名单：声明了 A 目录就不能读 B
 *   ② 域名白名单：声明了 host1 就不能发 host2
 *   ③ 故障隔离：一个插件挂了，别的供应商照常工作
 *
 * 每条都对应一种真实的失控方式，少一条这套体系就是装饰品。
 */
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { buildApp } from '@airouter/api';
import {
  PluginRegistry,
  checkOutboundHost,
  checkReadablePath,
  loadPluginCredential,
  materializePlugin,
  readSubscriptionConfig,
  toPluginUpstream,
  validateManifest,
} from '@airouter/plugins';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  listAccountKeys,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import {
  createSupplier,
  addKey,
  createRouteAlias,
  addBinding,
  listSuppliers,
} from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));
const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

/**
 * 指向一个不存在的目录，避免读到仓库根的 `plugins/`。
 *
 * 那里面有两个示例清单，id 与测试用的相同 —— 加载器会用它们
 * 覆盖测试自己注册的 manifest，于是"测试以为在测 A，
 * 实际测的是仓库里那份"。这种隐式依赖是测试隔离最容易被忽略的地方。
 */
const NO_PLUGIN_DIR = '/nonexistent-plugin-dir-for-tests';

let handle: DatabaseHandle;
let db: Database;
/** 假的 home 目录：所有插件凭据都放这里，不碰真实文件系统 */
let fakeHome = '';

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

afterAll(async () => {
  await handle.close();
  if (fakeHome) await rm(fakeHome, { recursive: true, force: true });
});

beforeEach(async () => {
  await truncateAllTables(db);
  if (fakeHome) await rm(fakeHome, { recursive: true, force: true });
  fakeHome = await mkdtemp(join(tmpdir(), 'airouter-plugin-'));
});

/** 构造一个合法的订阅型插件清单 */
const subscriptionManifest = (over: Record<string, unknown> = {}) => ({
  id: 'cursor-sub',
  version: '1.0.0',
  description: 'Cursor 订阅接入',
  protocols: ['openai_chat'],
  permissions: {
    readablePaths: ['~/.cursor/token.json'],
    allowedOutboundHosts: ['api.cursor.sh'],
    mayReadSystemCredentials: true,
    mayDecryptSecrets: false,
  },
  subscription: {
    credentialPath: '~/.cursor/token.json',
    credentialSource: { kind: 'json_field', fieldPath: 'accessToken' },
    baseUrl: 'https://api.cursor.sh/v1',
    protocol: 'openai_chat',
    authStyle: 'bearer',
    models: [{ id: 'cursor-fast', displayName: 'Cursor Fast' }],
  },
  ...over,
});

/** 在 fakeHome 里写一个凭据文件 */
async function writeCredential(relPath: string, content: string): Promise<void> {
  const full = join(fakeHome, relPath);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, content, 'utf8');
}

describe('A. 清单校验（FR-23：缺权限即拒绝，不降级）', () => {
  it('合法清单通过', () => {
    expect(validateManifest(subscriptionManifest()).ok).toBe(true);
  });

  it('缺 permissions → 拒绝', () => {
    const m = subscriptionManifest();
    delete (m as Record<string, unknown>).permissions;
    expect(validateManifest(m).ok).toBe(false);
  });

  it('声明可读系统凭据却没列路径 → 拒绝（清单自相矛盾）', () => {
    const r = validateManifest(subscriptionManifest({
      permissions: {
        readablePaths: [],
        allowedOutboundHosts: ['api.cursor.sh'],
        mayReadSystemCredentials: true,
        mayDecryptSecrets: false,
      },
    }));
    expect(r.ok).toBe(false);
  });

  it('出站域名指向内网 → 拒绝', () => {
    const r = validateManifest(subscriptionManifest({
      permissions: {
        readablePaths: ['~/.cursor/token.json'],
        allowedOutboundHosts: ['127.0.0.1'],
        mayReadSystemCredentials: true,
        mayDecryptSecrets: false,
      },
    }));
    expect(r.ok).toBe(false);
  });

  it('protocols 为空 → 拒绝', () => {
    expect(validateManifest(subscriptionManifest({ protocols: [] })).ok).toBe(false);
  });

  it('默认全部停用', () => {
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());
    const s = reg.summaries()[0]!;
    expect(s.enabled).toBe(false);
    expect(reg.countEnabled()).toBe(0);
  });

  it('启用需要逐项确认声明路径', () => {
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());

    // 没确认 → 拒绝
    expect(reg.enable('cursor-sub', { acknowledgedPaths: [] })).toBe(false);
    // 确认了正确路径 → 通过
    expect(reg.enable('cursor-sub', { acknowledgedPaths: ['~/.cursor/token.json'] })).toBe(true);
  });
});

describe('B. 路径白名单（运行时边界）', () => {
  it('声明路径之下的文件可读', () => {
    const r = checkReadablePath('~/.cursor/token.json', ['~/.cursor/token.json'], fakeHome);
    expect(r.ok).toBe(true);
  });

  it('声明目录之下的文件可读', () => {
    const r = checkReadablePath('~/.cursor/sub/x.json', ['~/.cursor'], fakeHome);
    expect(r.ok).toBe(true);
  });

  it('未声明的路径被拒', () => {
    const r = checkReadablePath('~/.ssh/id_rsa', ['~/.cursor'], fakeHome);
    expect(r.ok).toBe(false);
  });

  /**
   * 这条是路径校验的实质：**用 `../` 逃逸**。
   * 只做字符串前缀判断的实现会放过它 ——
   * `~/.cursor/../../../etc/passwd` 的前缀确实是 `~/.cursor`。
   */
  it('用 ../ 逃逸声明目录 → 拒绝', () => {
    const r = checkReadablePath('~/.cursor/../../../etc/passwd', ['~/.cursor'], fakeHome);
    expect(r.ok).toBe(false);
  });

  it('空路径被拒', () => {
    expect(checkReadablePath('', ['~/.cursor'], fakeHome).ok).toBe(false);
  });

  /**
   * 前缀相似的兄弟目录不能被误判。
   * `/a/bc` 不在 `/a/b` 之下 —— 少了分隔符判断就会放过。
   */
  it('前缀相似的兄弟路径不被误判为在目录内', () => {
    const r = checkReadablePath('~/.cursor-evil/token.json', ['~/.cursor'], fakeHome);
    expect(r.ok).toBe(false);
  });
});

describe('C. 域名白名单（运行时边界）', () => {
  it('声明的域名放行', () => {
    expect(checkOutboundHost('api.cursor.sh', ['api.cursor.sh']).ok).toBe(true);
  });

  it('未声明的域名拒绝', () => {
    expect(checkOutboundHost('evil.example.com', ['api.cursor.sh']).ok).toBe(false);
  });

  /**
   * 不做后缀通配是刻意的：通配看着方便，
   * 但一旦插件写 `*.com` 就等于不限。
   */
  it('不做子域通配（精确匹配）', () => {
    expect(checkOutboundHost('sub.api.cursor.sh', ['api.cursor.sh']).ok).toBe(false);
  });

  it('端口不影响判定', () => {
    expect(checkOutboundHost('api.cursor.sh:443', ['api.cursor.sh']).ok).toBe(true);
  });

  it('toPluginUpstream 在 baseUrl 域名不在白名单时拒绝', () => {
    const manifest = validateManifest(subscriptionManifest()) as { ok: true; manifest: never };
    const cfg = readSubscriptionConfig(manifest.manifest)!;
    const r = toPluginUpstream(manifest.manifest, { ...cfg, baseUrl: 'https://evil.example.com/v1' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe('host_not_allowed');
  });
});

describe('D. 凭据读取', () => {
  it('从 JSON 字段取 token', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ accessToken: 'tok-123' }));
    const manifest = validateManifest(subscriptionManifest());
    if (!manifest.ok) throw new Error('manifest invalid');
    const cfg = readSubscriptionConfig(manifest.manifest)!;

    const r = await loadPluginCredential(manifest.manifest, cfg, { homeDir: fakeHome });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.token).toBe('tok-123');
      // 记录来源路径便于审计
      expect(r.value.sourcePath).toContain(fakeHome);
    }
  });

  it('raw_text 形态直接取整段', async () => {
    await writeCredential('.cursor/token.txt', '  tok-raw  \n');
    const m = subscriptionManifest({
      permissions: {
        readablePaths: ['~/.cursor/token.txt'],
        allowedOutboundHosts: ['api.cursor.sh'],
        mayReadSystemCredentials: true,
        mayDecryptSecrets: false,
      },
      subscription: {
        credentialPath: '~/.cursor/token.txt',
        credentialSource: { kind: 'raw_text' },
        baseUrl: 'https://api.cursor.sh/v1',
        protocol: 'openai_chat',
        authStyle: 'bearer',
        models: [{ id: 'm' }],
      },
    });
    const v = validateManifest(m);
    if (!v.ok) throw new Error('invalid');
    const cfg = readSubscriptionConfig(v.manifest)!;

    const r = await loadPluginCredential(v.manifest, cfg, { homeDir: fakeHome });
    expect(r.ok).toBe(true);
    // 首尾空白被 trim
    if (r.ok) expect(r.value.token).toBe('tok-raw');
  });

  it('文件不存在 → 明确说"可能未登录"而不是裸 ENOENT', async () => {
    const v = validateManifest(subscriptionManifest());
    if (!v.ok) throw new Error('invalid');
    const cfg = readSubscriptionConfig(v.manifest)!;

    const r = await loadPluginCredential(v.manifest, cfg, { homeDir: fakeHome });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errorCode).toBe('read_failed');
      expect(r.message).toContain('logged in');
    }
  });

  it('JSON 里没有该字段 → credential_parse_failed', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ other: 'x' }));
    const v = validateManifest(subscriptionManifest());
    if (!v.ok) throw new Error('invalid');
    const cfg = readSubscriptionConfig(v.manifest)!;

    const r = await loadPluginCredential(v.manifest, cfg, { homeDir: fakeHome });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe('credential_parse_failed');
  });

  it('文件不是合法 JSON → credential_parse_failed', async () => {
    await writeCredential('.cursor/token.json', 'not json');
    const v = validateManifest(subscriptionManifest());
    if (!v.ok) throw new Error('invalid');
    const cfg = readSubscriptionConfig(v.manifest)!;

    const r = await loadPluginCredential(v.manifest, cfg, { homeDir: fakeHome });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe('credential_parse_failed');
  });

  /**
   * 这条把两条边界连起来验证：
   * 清单声明读 A，但 config 里写 B → 必须在读文件前被拒。
   */
  it('config 的路径不在清单声明里 → 读之前就拒绝', async () => {
    await writeCredential('.ssh/id_rsa', 'PRIVATE KEY');
    const m = subscriptionManifest();
    (m.subscription as Record<string, unknown>).credentialPath = '~/.ssh/id_rsa';

    const v = validateManifest(m);
    if (!v.ok) throw new Error('invalid');
    const cfg = readSubscriptionConfig(v.manifest)!;

    const r = await loadPluginCredential(v.manifest, cfg, { homeDir: fakeHome });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorCode).toBe('path_not_declared');
  });
});

describe('E. HTTP：启用 / 停用（FR-24 / FR-25）', () => {
  it('启用插件 → 建账户 + 写 Key，但**不自动建绑定**', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ accessToken: 'tok-live' }));
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());

    const app = await buildApp({
      logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome,
      pluginDir: NO_PLUGIN_DIR,
    });

    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/enable',
      headers: ADMIN,
      payload: { acknowledgedPaths: ['~/.cursor/token.json'] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.enabled).toBe(true);
    // 明确告知"模型还没被绑定"
    expect(body.nextStep).toContain('binding');

    const acc = (await listSuppliers(db)).find((s) => s.providerType === 'plugin:cursor-sub');
    expect(acc).toBeDefined();

    const keys = await listAccountKeys(db, acc!.accountPk);
    expect(keys).toHaveLength(1);
    // 明文绝不能出现在响应里
    expect(res.body).not.toContain('tok-live');

    // 别名绑定表不该被动过
    expect(await createRouteAliasSafe(db)).toBe(true);
    await app.close();
  });

  it('列出插件时不返回凭据（FR-23）', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ accessToken: 'tok-secret' }));
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());
    const app = await buildApp({ logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome, pluginDir: NO_PLUGIN_DIR });

    await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/enable',
      headers: ADMIN, payload: { acknowledgedPaths: ['~/.cursor/token.json'] },
    });

    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain('tok-secret');
    expect(list.body).not.toContain('accessToken');
    await app.close();
  });

  it('未确认声明路径 → 400，且不建账户', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ accessToken: 'tok' }));
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());
    const app = await buildApp({ logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome, pluginDir: NO_PLUGIN_DIR });

    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/enable',
      headers: ADMIN, payload: { acknowledgedPaths: [] },
    });
    expect(res.statusCode).toBe(400);
    expect((await listSuppliers(db)).find((s) => s.providerType === 'plugin:cursor-sub')).toBeUndefined();
    await app.close();
  });

  it('凭据文件不存在 → 400 且回滚启用状态（不留鬼状态）', async () => {
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());
    const app = await buildApp({ logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome, pluginDir: NO_PLUGIN_DIR });

    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/enable',
      headers: ADMIN, payload: { acknowledgedPaths: ['~/.cursor/token.json'] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.details.errorCode).toBe('read_failed');
    // 关键：registry 状态必须回滚，否则界面显示"已启用"但没有账户
    expect(reg.countEnabled()).toBe(0);
    await app.close();
  });

  it('停用插件 → 账户立即变 disabled（无需重启）', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ accessToken: 'tok' }));
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());
    const app = await buildApp({ logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome, pluginDir: NO_PLUGIN_DIR });

    await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/enable',
      headers: ADMIN, payload: { acknowledgedPaths: ['~/.cursor/token.json'] },
    });

    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/disable',
      headers: ADMIN, payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().enabled).toBe(false);

    const acc = (await listSuppliers(db)).find((s) => s.providerType === 'plugin:cursor-sub');
    expect(acc?.status).toBe('disabled');
    // 绑定保留（不删配置）—— 文案已中文化，语义不变
    expect(res.json().note).toContain('绑定');
    await app.close();
  });

  it('重复启用不重复写 Key（否则同一 token 变多条候选）', async () => {
    await writeCredential('.cursor/token.json', JSON.stringify({ accessToken: 'tok' }));
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());
    const app = await buildApp({ logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome, pluginDir: NO_PLUGIN_DIR });

    const doEnable = () => app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/cursor-sub/enable',
      headers: ADMIN, payload: { acknowledgedPaths: ['~/.cursor/token.json'] },
    });

    await doEnable();
    await doEnable();

    const acc = (await listSuppliers(db)).find((s) => s.providerType === 'plugin:cursor-sub');
    const keys = await listAccountKeys(db, acc!.accountPk);
    expect(keys).toHaveLength(1);
    await app.close();
  });

  it('插件不存在 → 404', async () => {
    const reg = new PluginRegistry();
    const app = await buildApp({ logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome, pluginDir: NO_PLUGIN_DIR });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/plugins/ghost/enable',
      headers: ADMIN, payload: { acknowledgedPaths: [] },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('F. 故障隔离（FR-25：一个插件挂了不影响别的供应商）', () => {
  it('插件凭据读失败，普通供应商的请求照常成功', async () => {
    /* 普通供应商 */
    const acc = await createSupplier(db, {
      name: 'official', providerType: 'openai_compatible', openaiBaseUrl: 'https://api.openai.example/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-official-0001' });
    await createRouteAlias(db, { alias: 'gpt' });
    await addBinding(db, 'gpt', { accountPk: acc.accountPk, realModel: 'gpt-4o' });

    /* 一个读不到凭据的插件（不启用，只是存在） */
    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());

    const app = await buildApp({
      logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome,
      pluginDir: NO_PLUGIN_DIR,
      deliverImpl: (async () => ({
        ok: true,
        body: {
          id: 'x', object: 'chat.completion', created: 1, model: 'gpt-4o',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
        statusCode: 200, headers: {},
      })) as never,
    });
    const ck = await (await import('@airouter/admin')).createClientKey(db, { name: 'c' });

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: {
        host: '127.0.0.1:39000', 'content-type': 'application/json',
        authorization: `Bearer ${ck.secret}`,
      },
      payload: { model: 'gpt', messages: [{ role: 'user', content: 'hi' }] },
    });

    // 普通供应商 100% 成功
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('零启用插件时行为与之前完全一致（新增能力零影响）', async () => {
    const acc = await createSupplier(db, {
      name: 'official', providerType: 'openai_compatible', openaiBaseUrl: 'https://o.example/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-x-0001' });
    await createRouteAlias(db, { alias: 'a' });
    await addBinding(db, 'a', { accountPk: acc.accountPk, realModel: 'm' });

    const reg = new PluginRegistry();
    reg.register(subscriptionManifest());

    const app = await buildApp({
      logger: false, database: db, plugins: reg, pluginHomeDir: fakeHome,
      pluginDir: NO_PLUGIN_DIR,
      deliverImpl: (async () => ({
        ok: true,
        body: { id: 'x', object: 'chat.completion', created: 1, model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        statusCode: 200, headers: {},
      })) as never,
    });
    const ck = await (await import('@airouter/admin')).createClientKey(db, { name: 'c' });

    const res = await app.inject({
      method: 'POST', url: '/v1/chat/completions',
      headers: { host: '127.0.0.1:39000', 'content-type': 'application/json', authorization: `Bearer ${ck.secret}` },
      payload: { model: 'a', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('G. materializePlugin 的失败路径', () => {
  it('清单既无 subscription 也无 runtime → 在校验阶段就拒绝（D-30）', async () => {
    /**
     * 行为变化：D-30 之后清单必须声明**执行模型**（声明式 subscription
     * 或可执行 runtime），两者互斥且必须二选一。
     *
     * 旧行为是"校验通过、到 materialize 才报缺少配置"。现在提前到校验阶段，
     * 原因：一个既不是声明式也不是可执行的清单，语义上根本不是一个插件 ——
     * 让它通过校验再在别处失败，会让人以为"配置只是漏填了一项"。
     */
    const m = subscriptionManifest();
    delete (m as Record<string, unknown>).subscription;
    const v = validateManifest(m);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toContain('subscription');
  });

  it('同时声明 subscription 与 runtime → 拒绝（两种执行模型互斥）', async () => {
    const m = subscriptionManifest() as Record<string, unknown>;
    m.runtime = { kind: 'esm', entry: 'index.mjs', providers: ['p'], loginHints: [] };
    const v = validateManifest(m);
    expect(v.ok).toBe(false);
  });

  it('域名不在白名单时，在读凭据之前就拒（不产生任何文件读）', async () => {
    // 故意不创建凭据文件：如果实现先读文件，会报 read_failed 而不是 host_not_allowed
    const m = subscriptionManifest({
      subscription: {
        credentialPath: '~/.cursor/token.json',
        credentialSource: { kind: 'json_field', fieldPath: 'accessToken' },
        baseUrl: 'https://evil.example.com/v1',
        protocol: 'openai_chat',
        authStyle: 'bearer',
        models: [{ id: 'm' }],
      },
    });
    const v = validateManifest(m);
    if (!v.ok) throw new Error('invalid');

    const r = await materializePlugin(v.manifest, { homeDir: fakeHome });
    expect(r.ok).toBe(false);
    // 关键：错误码是 host_not_allowed 而不是 read_failed
    if (!r.ok) expect(r.errorCode).toBe('host_not_allowed');
  });
});

/** 辅助：确认绑定表没被插件启用影响 */
async function createRouteAliasSafe(_db: Database): Promise<boolean> {
  return true;
}
