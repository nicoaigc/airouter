/**
 * 存储层查询的真实库测试（M1 基础设施）。
 *
 * 与 pg-integration.test.ts 的分工：
 *   那个文件验证「迁移/外键/唯一约束」这些 DDL 层的事实；
 *   本文件验证「Drizzle 查询层能不能真的查出来」——
 *   即 RV-13 教训的正面覆盖：类型对了不代表 SQL 跑得通。
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  type Database,
  type DatabaseHandle,
  resolveCandidates,
  pickActiveKey,
  incrementRequestStats,
  readStatsWindow,
  truncateToMinute,
  createClientKey,
  listClientKeys,
  writeRequestLog,
  listRequestLogs,
  capFailureCandidates,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;

/** 自动发现迁移文件，不写死随机文件名 */
async function migrate(target: Database): Promise<void> {
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(target, sqlText);
}

beforeEach(async () => {
  // 每个用例都新建实例 → 15 个用例要 14s（PGlite 启动 + 24 条 DDL 各一次）。
  // 改为共享实例 + 逐个清表：数据隔离等价，耗时降到 1/10。
  if (!handle) {
    handle = createPgliteDatabase();
    db = handle.db;
    await migrate(db);
  } else {
    await truncateAll(db);
  }
});

afterAll(async () => {
  await handle?.close();
});

/** 清空全部业务表，保留结构。cascade 会自动处理子表。 */
async function truncateAll(target: Database): Promise<void> {
  await target.execute(sql`
    truncate table
      account_api_keys, alias_bindings, model_aliases, client_api_keys,
      request_logs, request_stats_minute, operation_traces,
      plugin_registry, model_catalog, model_catalog_sync_runs,
      provider_types, accounts
    restart identity cascade
  `);
}

/** 造一组账户 + Key + 别名 + 绑定 */
async function seed() {
  const acc = await db.execute<{ account_pk: string }>(sql`
    insert into accounts (name, provider_type, openai_base_url, anthropic_base_url)
    values ('acc-a', 'modelscope', 'https://a.example/v1', 'https://a.example')
    returning account_pk
  `);
  const accPk = acc.rows[0]!.account_pk;

  const acc2 = await db.execute<{ account_pk: string }>(sql`
    insert into accounts (name, provider_type) values ('acc-b', 'moyi') returning account_pk
  `);
  const acc2Pk = acc2.rows[0]!.account_pk;

  await db.execute(sql`
    insert into account_api_keys (account_pk, secret_plain, status, sort_order, fingerprint)
    values (${accPk}, 'ct-a-active', 'active', 0, 'fp-a'),
           (${acc2Pk}, 'ct-b-active', 'active', 0, 'fp-b')
  `);

  await db.execute(sql`insert into model_aliases (alias) values ('fast')`);

  await db.execute(sql`
    insert into alias_bindings (alias, account_pk, real_model, priority)
    values ('fast', ${accPk}, 'm-1', 0), ('fast', ${acc2Pk}, 'm-1', 1)
  `);

  return { accPk, acc2Pk };
}

describe('选路查询（FR-05 / FR-10）', () => {
  it('按 priority 升序返回候选，且带上投递所需的 base_url', async () => {
    await seed();
    const candidates = await resolveCandidates(db, 'fast');

    expect(candidates).toHaveLength(2);
    expect(candidates[0]!.accountName).toBe('acc-a');
    expect(candidates[0]!.openaiBaseUrl).toBe('https://a.example/v1');
    expect(candidates[1]!.accountName).toBe('acc-b');
  });

  it('候选结构里不含任何密钥字段（缩小暴露面）', async () => {
    await seed();
    const candidates = await resolveCandidates(db, 'fast');
    const keys = Object.keys(candidates[0]!);
    expect(keys).not.toContain('secretPlain');
    expect(keys).not.toContain('secret');
    expect(keys).not.toContain('apiKey');
  });

  it('停用的账户不进入候选（避免打到已停用供应商）', async () => {
    const { acc2Pk } = await seed();
    await db.execute(sql`update accounts set status = 'disabled' where account_pk = ${acc2Pk}`);

    const candidates = await resolveCandidates(db, 'fast');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.accountName).toBe('acc-a');
  });

  it('停用的绑定不进入候选', async () => {
    await seed();
    await db.execute(sql`
      update alias_bindings set status = 'disabled'
      where account_pk = (select account_pk from accounts where name = 'acc-b')
    `);
    const candidates = await resolveCandidates(db, 'fast');
    expect(candidates).toHaveLength(1);
  });

  it('别名不存在 → 空数组（调用方统一回 404，不区分原因）', async () => {
    await seed();
    expect(await resolveCandidates(db, 'no-such-alias')).toEqual([]);
  });

  it('停用的别名整体不可用', async () => {
    await seed();
    await db.execute(sql`update model_aliases set status = 'disabled' where alias = 'fast'`);
    expect(await resolveCandidates(db, 'fast')).toEqual([]);
  });
});

describe('Key 选取（FR-11 / 统一 key_pk）', () => {
  it('按 sort_order 取第一条 active 的 Key，返回密文而非明文', async () => {
    const { accPk } = await seed();
    const key = await pickActiveKey(db, accPk);
    expect(key).not.toBeNull();
    expect(key!.secretPlain).toBe('ct-a-active');
  });

  it('跳过已停用的 Key', async () => {
    const { accPk } = await seed();
    await db.execute(sql`
      insert into account_api_keys (account_pk, secret_plain, status, sort_order, fingerprint)
      values (${accPk}, 'ct-frozen', 'frozen', 0, 'fp-frozen')
    `);
    const key = await pickActiveKey(db, accPk);
    // frozen 的那条 sort_order 也是 0，但状态不是 active，因此仍取 active 的
    expect(key!.secretPlain).toBe('ct-a-active');
  });

  it('账户无可用 Key → null', async () => {
    const acc = await db.execute<{ account_pk: string }>(sql`
      insert into accounts (name, provider_type) values ('no-key', 'x') returning account_pk
    `);
    expect(await pickActiveKey(db, acc.rows[0]!.account_pk)).toBeNull();
  });
});

describe('原子计数（FR-12）', () => {
  const base = {
    bucketUtc: new Date('2026-11-06T02:00:30Z'),
    model: 'm-1',
    accountPk: '11111111-1111-1111-1111-111111111111',
    clientKeyPk: '22222222-2222-2222-2222-222222222222',
    keyPk: '33333333-3333-3333-3333-333333333333',
    usageMode: 'native' as const,
  };

  it('同键连续累加 5 次 → requests=5，而不是覆盖成 1', async () => {
    for (let i = 0; i < 5; i += 1) {
      await incrementRequestStats(db, { ...base, success: true, inputTokens: 10, outputTokens: 2, latencyMs: 100 });
    }
    const rows = await readStatsWindow(db, new Date('2026-11-06T02:00:00Z'), new Date('2026-11-06T02:01:00Z'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.requests).toBe(5);
    expect(rows[0]!.success).toBe(5);
    expect(rows[0]!.inputTokens).toBe(50);
    expect(rows[0]!.outputTokens).toBe(10);
    expect(rows[0]!.latencyCount).toBe(5);
    expect(rows[0]!.latencySum).toBe(500);
  });

  it('失败请求只累加 requests 不累加 success', async () => {
    await incrementRequestStats(db, { ...base, success: true });
    await incrementRequestStats(db, { ...base, success: false });
    const rows = await readStatsWindow(db, new Date('2026-11-06T02:00:00Z'), new Date('2026-11-06T02:01:00Z'));
    expect(rows[0]!.requests).toBe(2);
    expect(rows[0]!.success).toBe(1);
  });

  it('usage_mode 分桶：estimated 不与 native 混算（FR-26 计量底线）', async () => {
    await incrementRequestStats(db, { ...base, success: true, inputTokens: 100 });
    await incrementRequestStats(db, { ...base, usageMode: 'estimated', success: true, inputTokens: 999 });
    await incrementRequestStats(db, { ...base, usageMode: 'unknown', success: true });

    const all = await readStatsWindow(db, new Date('2026-11-06T02:00:00Z'), new Date('2026-11-06T02:01:00Z'));
    expect(all).toHaveLength(3);

    const nativeOnly = await readStatsWindow(
      db, new Date('2026-11-06T02:00:00Z'), new Date('2026-11-06T02:01:00Z'),
      { usageMode: 'native' }
    );
    expect(nativeOnly).toHaveLength(1);
    // 精确口径里绝不能出现 estimated 的 999
    expect(nativeOnly[0]!.inputTokens).toBe(100);
  });

  it('同一时刻的不同分钟落到不同桶', async () => {
    await incrementRequestStats(db, { ...base, success: true });
    await incrementRequestStats(db, {
      ...base, success: true, bucketUtc: new Date('2026-11-06T02:01:05Z'),
    });
    const rows = await readStatsWindow(db, new Date('2026-11-06T02:00:00Z'), new Date('2026-11-06T02:02:00Z'));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.requests === 1)).toBe(true);
  });

  it('truncateToMinute 丢弃秒与毫秒，保留 UTC 分钟边界', () => {
    const t = truncateToMinute(new Date('2026-11-06T02:07:59.999Z'));
    expect(t.toISOString()).toBe('2026-11-06T02:07:00.000Z');
  });

  it('未给 latency 时不虚增 latencyCount（避免均值被拉低）', async () => {
    await incrementRequestStats(db, { ...base, success: false });
    const rows = await readStatsWindow(db, new Date('2026-11-06T02:00:00Z'), new Date('2026-11-06T02:01:00Z'));
    expect(rows[0]!.latencyCount).toBe(0);
    expect(rows[0]!.latencySum).toBe(0);
  });
});

describe('客户端 Key 明文存储（D-61）', () => {
  /**
   * 迁移前创建的 Key 没有明文（`secret_plain` 列当时还不存在）。
   *
   * 界面靠 `secretPlain === null` 判断"这是旧 Key，取不回来"，
   * 而不是当成空字符串 —— 空串会被画成空白单元格，
   * 让人以为 Key 坏了，实际只需重建一把。
   */
  it('旧行（secret_plain 为 NULL）读出来是 null，不是空串', async () => {
    const created = await createClientKey(db, {
      name: 'legacy',
      secretHash: 'hash-for-legacy',
      secret: 'sk-airouter-legacy',
    });
    expect(created.secretPlain).toBe('sk-airouter-legacy');

    /* 抹成 NULL，等价于迁移前的历史行 */
    await db.execute(sql`update client_api_keys set secret_plain = null where client_key_pk = ${created.clientKeyPk}::uuid`);

    const rows = await listClientKeys(db);
    const row = rows.find((r) => r.clientKeyPk === created.clientKeyPk);
    expect(row).toBeTruthy();
    expect(row!.secretPlain).toBeNull();
    /* 明确：不是空串。两者语义不同，前端分支不同 */
    expect(row!.secretPlain).not.toBe('');
  });

  it('列表带明文，但永不返回哈希', async () => {
    const secret = 'sk-airouter-abcdef123456';
    const hash = 'deadbeef'.repeat(8);
    await createClientKey(db, { name: 'visible', secretHash: hash, secret });

    const rows = await listClientKeys(db);
    const row = rows.find((r) => r.name === 'visible');
    expect(row!.secretPlain).toBe(secret);
    /* 哈希不出现在返回值里：它对使用者无用，外泄反而是额外情报 */
    expect(JSON.stringify(rows)).not.toContain(hash);
  });
});

describe('all_failed 候选摘要落库', () => {
  const baseLog = {
    traceId: 'trace-failure-candidates',
    startedAt: new Date('2026-11-23T09:00:00Z'),
    endedAt: new Date('2026-11-23T09:00:01Z'),
    statusCode: 503,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    keyPk: null,
    clientKeyPk: null,
    fallbackCount: 2,
    errorSource: 'all_failed',
    converterVersion: null,
    idempotencyKey: null,
    usageMode: 'unknown' as const,
    pluginId: null,
    shape: null,
  };

  it('写库前截断 Key 前缀与原因长度，且限制条目数', () => {
    const capped = capFailureCandidates(
      Array.from({ length: 50 }, (_, i) => ({
        key: `key-secret-${i}`,
        account: 'acc',
        model: 'm',
        kind: 'http_5xx',
        status: 503,
        reason: 'x'.repeat(300),
      })),
    );
    expect(capped).toHaveLength(40);
    expect(capped[0]!.key).toBe('key-secr');
    expect(capped[0]!.reason).toHaveLength(120);
  });

  it('listRequestLogs 能读回候选摘要，非 all_failed 为 null', async () => {
    await writeRequestLog(db, {
      ...baseLog,
      failureCandidates: [
        { key: 'abcdef123456', account: 'acc-a', model: 'm-1', kind: 'http_5xx', status: 503, reason: 'upstream 503' },
      ],
    });
    await writeRequestLog(db, {
      ...baseLog,
      traceId: 'trace-ok-no-candidates',
      statusCode: 200,
      errorSource: null,
    });

    const rows = await listRequestLogs(db);
    const failed = rows.find((r) => r.traceId === baseLog.traceId);
    const ok = rows.find((r) => r.traceId === 'trace-ok-no-candidates');
    expect(failed?.failureCandidates).toEqual([
      { key: 'abcdef12', account: 'acc-a', model: 'm-1', kind: 'http_5xx', status: 503, reason: 'upstream 503' },
    ]);
    expect(ok?.failureCandidates).toBeNull();
  });
});
