/**
 * 配置导入导出（FR-06）。
 *
 * 最重要的一条断言是「dry-run 零写入」。它不能靠"看代码觉得没写"来保证 ——
 * 必须真的数一下执行前后的行数。因为这个约束一旦失效，
 * 后果是使用者以为在看预览，实际上库已经被改了。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';
import { planImport, assertNoSecrets, type ExportBundle } from '@airouter/admin';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  exportBundle,
  collectExisting,
  applyImport,
  accountsNeedingKeys,
  tableCounts,
  findAccountPkByName,
  getAccountBaseUrlByName,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { addBinding, addKey, createClientKey, createRouteAlias, createSupplier } from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;
let app: FastifyInstance | undefined;

const ADMIN = { host: '127.0.0.1:39000', 'x-airouter-local': '1', 'content-type': 'application/json' };

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
});

beforeEach(async () => {
  await truncateAllTables(db);
  if (app) { await app.close(); app = undefined; }
});

afterAll(async () => {
  await app?.close();
  await handle?.close();
});

/**
 * 数核心表行数，用于证明 dry-run 零写入。
 * 直接用 storage 的 tableCounts 而不是自己写 SQL ——
 * 测试若自己维护一份表清单，新增表时会漏改，"零写入"断言就形同虚设。
 */
const rowCounts = () => tableCounts(db);

/** 造一份含 5 active / 1 disabled 的导入包（对齐 PRD 验收基准） */
function makeBundle(overrides: Partial<ExportBundle> = {}): ExportBundle {
  const accounts = Array.from({ length: 5 }, (_, i) => ({
    name: `acc-${i}`,
    providerType: 'openai_compatible',
    openaiBaseUrl: `https://api${i}.example.com/v1`,
    anthropicBaseUrl: null,
    anthropicAuthStyle: null,
    anthropicStreamProtocol: null,
    status: 'active',
    keys: [{ masked: 'sk-x-****1111', fingerprint: `fp${i}`, alias: null, status: 'active', sortOrder: 10 }],
  }));
  accounts.push({
    name: 'acc-disabled',
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://api-disabled.example.com/v1',
    anthropicBaseUrl: null,
    anthropicAuthStyle: null,
    anthropicStreamProtocol: null,
    status: 'disabled',
    keys: [],
  } as never);

  return {
    formatVersion: 1,
    exportedAt: new Date().toISOString(),
    schemaHint: 'airouter-m1',
    accounts,
    aliases: [
      {
        alias: 'claude-sonnet',
        status: 'active',
        bindings: [
          { accountName: 'acc-0', realModel: 'claude-sonnet-4', priority: 10, status: 'active' },
          { accountName: 'acc-1', realModel: 'claude-sonnet-4', priority: 20, status: 'active' },
        ],
      },
    ],
    providerTypes: [
      { typeKey: 'openai_compatible', strategyType: 'rate_limit', config: null, builtIn: true },
    ],
    ...overrides,
  };
}

describe('A. 导出不含密钥', () => {
  it('导出的 Key 只有 masked 与 fingerprint，没有明文', async () => {
    const acc = await createSupplier(db, {
      name: 'a', providerType: 'openai_compatible', openaiBaseUrl: 'https://a.example.com/v1',
    });
    // 完整密钥写进库
    await addKey(db, acc.accountPk, { secret: 'sk-ms-SUPERSECRET-12345678', alias: 'primary' });

    const bundle = await exportBundle(db);
    const text = JSON.stringify(bundle);

    // 明文绝不能出现，甚至不能出现它的片段
    expect(text).not.toContain('SUPERSECRET');
    expect(text).not.toContain('sk-ms-SUPERSECRET');
    // 掩码要在
    expect(text).toContain('****5678');
    // 也不能有明文字段名
    for (const k of ['secret', 'secretPlain', 'secret_plain', 'apiKey']) {
      expect(text).not.toContain(`"${k}"`);
    }
  });

  it('assertNoSecrets 会拒绝含明文字段的包', () => {
    const bad = makeBundle() as unknown as { accounts: Array<Record<string, unknown>> };
    bad.accounts[0]!['secretPlain'] = 'sk-x';
    expect(() => assertNoSecrets(bad as unknown as ExportBundle)).toThrow(/forbidden key/);
  });

  it('导出内容可被 assertNoSecrets 接受', async () => {
    const acc = await createSupplier(db, {
      name: 'a', providerType: 'openai_compatible', openaiBaseUrl: 'https://a.example.com/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-ms-abc-1234567890' });
    const bundle = await exportBundle(db);
    expect(() => assertNoSecrets(bundle)).not.toThrow();
  });
});

describe('B. dry-run 计划（纯函数）', () => {
  it('5 active / 1 disabled / 冲突 0 / 跳过 0（对齐 PRD 验收）', () => {
    const r = planImport(makeBundle(), { accountNames: [], aliases: [], providerTypes: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.accountsToAdd).toEqual({ active: 5, disabled: 1 });
    expect(r.plan.conflicts).toHaveLength(0);
    expect(r.plan.skipped).toHaveLength(0);
    expect(r.plan.summary).toBe('新增 5 active / 1 disabled / 冲突 0 / 跳过 0');
  });

  it('同名账户进冲突，不进新增（不覆盖现有配置）', () => {
    const r = planImport(makeBundle(), {
      accountNames: ['acc-0', 'acc-1'], aliases: [], providerTypes: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.conflicts).toHaveLength(2);
    expect(r.plan.accountsToAdd).toEqual({ active: 3, disabled: 1 });
  });

  it('同名别名进冲突', () => {
    const r = planImport(makeBundle(), {
      accountNames: [], aliases: ['claude-sonnet'], providerTypes: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.aliasesToAdd).toBe(0);
    expect(r.plan.conflicts.some((c) => c.kind === 'alias')).toBe(true);
  });

  it('格式版本不认识 → 拒绝（而不是猜）', () => {
    const r = planImport({ ...makeBundle(), formatVersion: 99 }, { accountNames: [], aliases: [], providerTypes: [] });
    expect(r.ok).toBe(false);
  });

  it('缺 name 的账户 → 跳过，且跳过原因可读', () => {
    const b = makeBundle();
    // 故意造一条非法记录：只有 providerType，没有 name。
    // 走 unknown 中转是必要的 —— 这不是类型安全漏洞，
    // 而是在模拟"外部 JSON 里出现了结构不符的对象"，那正是要测的输入。
    (b.accounts as unknown as Array<Record<string, unknown>>).push({ providerType: 'x' });
    const r = planImport(b, { accountNames: [], aliases: [], providerTypes: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.skipped).toHaveLength(1);
    expect(r.plan.skipped[0]?.reason).toContain('name');
  });

  it('非对象输入 → 拒绝', () => {
    expect(planImport(null, { accountNames: [], aliases: [], providerTypes: [] }).ok).toBe(false);
    expect(planImport('string', { accountNames: [], aliases: [], providerTypes: [] }).ok).toBe(false);
  });
});

describe('C. dry-run 零写入（FR-06 核心约束）', () => {
  it('调用 planImport 前后，所有表的行数完全不变', async () => {
    const acc = await createSupplier(db, {
      name: 'existing', providerType: 'openai_compatible', openaiBaseUrl: 'https://e.example.com/v1',
    });
    await addKey(db, acc.accountPk, { secret: 'sk-existing-0001' });
    await createRouteAlias(db, { alias: 'existing-alias' });
    await addBinding(db, 'existing-alias', { accountPk: acc.accountPk, realModel: 'm' });

    const before = await rowCounts();
    const existing = await collectExisting(db);
    planImport(makeBundle(), existing); // dry-run 只调这个纯函数
    const after = await rowCounts();

    expect(after).toEqual(before);
  });

  it('HTTP dry-run 端点不写库', async () => {
    app = await buildApp({ logger: false, database: db });
    const before = await rowCounts();

    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/dry-run',
      headers: ADMIN, payload: makeBundle(),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().dryRun).toBe(true);
    expect(res.json().summary).toBe('新增 5 active / 1 disabled / 冲突 0 / 跳过 0');
    expect(await rowCounts()).toEqual(before);
  });

  it('dry-run 会提示哪些账户导入后需要补 Key', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/dry-run',
      headers: ADMIN, payload: makeBundle(),
    });
    const needing = res.json().accountsNeedingKeys as Array<{ name: string; keyCount: number }>;
    // 5 个 active 账户在包里各有 1 个 Key 记录，disabled 那个没有
    expect(needing).toHaveLength(5);
    expect(needing[0]?.keyCount).toBe(1);
    // 关键：这是提示，不是密钥本身
    expect(JSON.stringify(needing)).not.toContain('sk-');
  });
});

describe('D. 执行导入', () => {
  it('真的写入，且数量与计划一致', async () => {
    const bundle = makeBundle();
    const existing = await collectExisting(db);
    const planned = planImport(bundle, existing);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;

    const applied = await applyImport(db, planned.bundle, planned.plan);
    expect(applied.accountsCreated).toBe(6);
    expect(applied.aliasesCreated).toBe(1);
    expect(applied.bindingsCreated).toBe(2);

    const counts = await rowCounts();
    expect(counts.accounts).toBe(6);
    expect(counts.model_aliases).toBe(1);
    expect(counts.alias_bindings).toBe(2);
  });

  it('导入的账户可以被选路（绑定关系真的建立）', async () => {
    const bundle = makeBundle();
    const existing = await collectExisting(db);
    const planned = planImport(bundle, existing);
    if (!planned.ok) throw new Error('plan failed');
    await applyImport(db, planned.bundle, planned.plan);

    const { resolveCandidates } = await import('@airouter/storage');
    // 导入的账户没有 Key，所以候选为空 —— 这正是"必须补 Key"的含义
    const cands = await resolveCandidates(db, 'claude-sonnet');
    expect(cands).toHaveLength(0);

    // 给 acc-0 补一个 Key 后就能选到
    const pk = await findAccountPkByName(db, 'acc-0');
    if (!pk) throw new Error('acc-0 missing');
    await addKey(db, pk, { secret: 'sk-acc0-after-import-0001' });

    const after = await resolveCandidates(db, 'claude-sonnet');
    expect(after.length).toBeGreaterThan(0);
  });

  it('冲突账户不被覆盖（原配置保持）', async () => {
    const acc = await createSupplier(db, {
      name: 'acc-0', providerType: 'openai_compatible', openaiBaseUrl: 'https://ORIGINAL.example.com/v1',
    });
    void acc;

    const bundle = makeBundle();
    const existing = await collectExisting(db);
    const planned = planImport(bundle, existing);
    if (!planned.ok) throw new Error('plan failed');
    await applyImport(db, planned.bundle, planned.plan);

    // 导入包里的 acc-0 是 api0.example.com，但库里原本是 ORIGINAL —— 必须保持后者
    expect(await getAccountBaseUrlByName(db, 'acc-0')).toBe('https://ORIGINAL.example.com/v1');
  });

  it('绑定指向不存在的账户时如实报告，不静默跳过', async () => {
    const bundle = makeBundle();
    bundle.aliases[0]!.bindings.push({
      accountName: 'ghost-account', realModel: 'x', priority: 30, status: 'active',
    });
    const existing = await collectExisting(db);
    const planned = planImport(bundle, existing);
    if (!planned.ok) throw new Error('plan failed');
    const applied = await applyImport(db, planned.bundle, planned.plan);

    expect(applied.bindingsSkipped).toHaveLength(1);
    expect(applied.bindingsSkipped[0]?.accountName).toBe('ghost-account');
    expect(applied.bindingsSkipped[0]?.reason).toContain('不存在');
  });

  it('HTTP apply 端点返回 applied 明细', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/apply',
      headers: ADMIN, payload: makeBundle(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().dryRun).toBe(false);
    expect(res.json().applied.accountsCreated).toBe(6);
    expect((await rowCounts()).accounts).toBe(6);
  });

  it('apply 会重算 plan，不信任客户端传的旧计划', async () => {
    app = await buildApp({ logger: false, database: db });
    // 先导入一次
    await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/apply', headers: ADMIN, payload: makeBundle(),
    });
    // 再导入同一份包：应全部进冲突，accountsCreated = 0
    const second = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/apply', headers: ADMIN, payload: makeBundle(),
    });
    expect(second.json().applied.accountsCreated).toBe(0);
    expect((await rowCounts()).accounts).toBe(6);
  });
});

describe('E. 导出/HTTP 与边界', () => {
  it('GET /config/export 带 Content-Disposition', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({ method: 'GET', url: '/api/v1/admin/config/export', headers: ADMIN });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-disposition'])).toContain('attachment');
    expect(res.json().formatVersion).toBe(1);
  });

  it('导入端点受本机边界保护', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/apply',
      headers: { host: 'evil.example', 'x-airouter-local': '1', 'content-type': 'application/json' },
      payload: makeBundle(),
    });
    expect(res.statusCode).toBe(403);
  });

  it('非法包 → 400 import_validation_failed', async () => {
    app = await buildApp({ logger: false, database: db });
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/apply',
      headers: ADMIN, payload: { formatVersion: 99 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('import_validation_failed');
  });

  it('含非掩码密钥的包 → 拒绝执行', async () => {
    app = await buildApp({ logger: false, database: db });
    const bad = makeBundle();
    // 把 masked 替换成看起来像明文的值
    (bad.accounts[0]!.keys[0] as unknown as Record<string, unknown>).masked = 'sk-ms-plaintextkey1234';
    const res = await app.inject({
      method: 'POST', url: '/api/v1/admin/config/import/apply', headers: ADMIN, payload: bad,
    });
    expect(res.statusCode).toBe(400);
    // 且没有写入
    expect((await rowCounts()).accounts).toBe(0);
  });
});

void accountsNeedingKeys;
void createClientKey;
