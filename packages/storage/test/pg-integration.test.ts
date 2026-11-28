/**
 * 真实 PostgreSQL 集成测试（PGlite / PostgreSQL 18.6 编译为 WASM）
 *
 * 存在的理由：RV-24「未验真实 PG」是 M0 唯一的硬遗留。
 * 此前 schema 测试只做元数据断言（表名、列名、默认值），
 * 但「迁移能否真的执行」「外键是否真的级联」「唯一索引是否真的拦住重复」
 * 这三件事只能靠一个真库回答 —— 这正是 RV-13 踩过的坑（纯函数全绿，写库必报错）。
 *
 * 边界（必须如实说明）：
 *   PGlite 是单连接串行执行，**无法验证并发语义**（如 100 并发下的原子计数误差）。
 *   那类断言仍需真实 PG 服务，属 M1 验收项，不在本文件假称已覆盖。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { loadMigrationSql } from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));

let db: PGlite;

/**
 * 业务表清单是 schema 契约，不是计数快照。
 *
 * 原先两处硬编码 `12`，新增 quota_reservations 后同时变红，
 * 而修法只是"把数字改大"——那训练出来的习惯是看见红就改数字，
 * 真丢了一张表时也会这么改。改成单一常量：加表只需在这里加一行，
 * 两处断言自动跟随，失败信息会明确指出少/多了哪张表。
 */
const EXPECTED_TABLES = [
  'accounts', 'account_api_keys', 'client_api_keys', 'provider_types',
  'model_aliases', 'alias_bindings', 'request_logs', 'request_stats_minute',
  'operation_traces', 'plugin_registry', 'model_catalog', 'model_catalog_sync_runs',
  'quota_reservations',
  /* D-31：运行时插件 OAuth 凭据（access/refresh/expires + meta） */
  'plugin_credentials',
  /* 每日更新检查结论（最新一次）与签到结果（按 +08:00 日历日） */
  'plugin_update_checks', 'plugin_checkin_results',
  /* D-54：迁移记账表。它不属于业务表，但必须是迁移产物 —— 否则重建库时
     记账会残留，新库被误判成"迁移全跑过"，之后新增的迁移永远不执行。 */
  'schema_migrations',
].sort();

/**
 * 迁移文件由 drizzle-kit 生成，名字随机（0000_slimy_gunslinger.sql 这种）。
 * 所以用 loadMigrationSql 自动发现并排序，不写死文件名 ——
 * 写死的话每次重新 generate 都要改测试，而那与业务无关。
 */
async function migrate(target: PGlite): Promise<number> {
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  const statements = sqlText
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sql of statements) await target.exec(sql);
  return statements.length;
}

beforeAll(async () => {
  db = new PGlite();
  await migrate(db);
}, 60_000);

afterAll(async () => {
  await db?.close();
});

describe('迁移在真实 PostgreSQL 上可执行（RV-24 解除）', () => {
  it('全部语句执行成功，且产出完整业务表集合', async () => {
    const r = await db.query<{ tablename: string }>(
      `select tablename from pg_tables where schemaname = 'public' order by tablename`
    );
    const names = r.rows.map((x) => x.tablename);
    expect(names).toEqual(EXPECTED_TABLES);
  });

  it('quota_reservations 唯一键真实存在，条件 UPSERT 串行口径不超发', async () => {
    const idx = await db.query<{ indexname: string }>(
      `select indexname from pg_indexes
       where schemaname = 'public' and indexname = 'quota_reservations_unique'`
    );
    expect(idx.rows).toHaveLength(1);

    const keyPk = '44444444-4444-4444-4444-444444444444';
    const windowStart = '2026-11-06T02:00:00Z';
    const reserve = `insert into quota_reservations (key_pk, window_start, reserved)
        values ($1, $2, 1)
      on conflict (key_pk, window_start) do update
        set reserved = quota_reservations.reserved + 1
        where quota_reservations.reserved < 3
      returning reserved`;

    const granted: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await db.query<{ reserved: string }>(reserve, [keyPk, windowStart]);
      if (r.rows.length > 0) granted.push(Number(r.rows[0]!.reserved));
    }
    expect(granted).toEqual([1, 2, 3]);

    const final = await db.query<{ reserved: string }>(
      `select reserved::text from quota_reservations where key_pk = $1 and window_start = $2`,
      [keyPk, windowStart]
    );
    expect(Number(final.rows[0]!.reserved)).toBe(3);
    await db.query(`delete from quota_reservations where key_pk = $1`, [keyPk]);
  });

  it('5 个外键真实存在于库中（不是只写在 schema 里）', async () => {
    const r = await db.query<{ count: string }>(
      `select count(*)::text as count from pg_constraint where contype = 'f'`
    );
    expect(Number(r.rows[0].count)).toBe(5);
  });

  it('6 个唯一索引真实存在', async () => {
    const r = await db.query<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = 'public' and indexname like '%unique%' order by indexname`
    );
    const names = r.rows.map((x) => x.indexname);
    expect(names).toHaveLength(6);
    expect(names).toEqual(
      expect.arrayContaining([
        'client_api_keys_secret_hash_unique',
        'alias_bindings_unique',
        'model_catalog_unique',
        'request_stats_minute_unique',
        'quota_reservations_unique',
        /* D-31：同一插件下同一 provider 只能有一份凭据，否则续期会写进两条 */
        'plugin_credentials_unique',
      ])
    );
  });

  it('迁移脚本可重复解析且结构稳定（防手工改 DDL 导致漂移）', async () => {
    const fresh = new PGlite();
    try {
      const n = await migrate(fresh);
      /**
       * 这里原先硬编码 `expect(n).toBe(24)`。
       *
       * 那个断言的问题不是"数字不对"，而是**它测的东西没有意义**：
       * 任何一次合法的迁移（比如加一个列）都会让它失败，而修法
       * 永远是"把数字改大"。这训练出的是"看到红就改数字"的习惯，
       * 真出事时也一样改 —— 门禁反而失效了。
       *
       * 改成断言结构：语句确实执行完了（n > 0），表数正确，
       * 且新增的架构变更真实落地。结构才是 DDL 漂移会破坏的东西。
       */
      expect(n).toBeGreaterThan(0);
      const t = await fresh.query<{ count: string }>(
        `select count(*)::text as count from pg_tables where schemaname = 'public'`
      );
      expect(Number(t.rows[0].count)).toBe(EXPECTED_TABLES.length);
    } finally {
      await fresh.close();
    }
  });

  it('request_logs 有 is_success 列与成功率索引（成功率口径的存储基础）', async () => {
    const fresh = new PGlite();
    try {
      await migrate(fresh);
      const col = await fresh.query<{ column_name: string; is_nullable: string }>(
        `select column_name, is_nullable from information_schema.columns
         where table_schema = 'public' and table_name = 'request_logs' and column_name = 'is_success'`
      );
      expect(col.rows).toHaveLength(1);
      // 可空是刻意的：迁移前的历史行没有值，聚合时按 unknown 处理而不是当失败
      expect(col.rows[0]!.is_nullable).toBe('YES');

      const idx = await fresh.query<{ indexname: string }>(
        `select indexname from pg_indexes
         where schemaname = 'public' and indexname = 'request_logs_success_idx'`
      );
      expect(idx.rows).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });
});

describe('外键级联真实生效（RV-15 的运行时验证）', () => {
  it('删除账户 → 其 Key / 绑定 / 目录条目一并消失，不留孤儿', async () => {
    const acc = await db.query<{ account_pk: string }>(
      `insert into accounts (name, provider_type) values ('tmp-acc', 'modelscope') returning account_pk`
    );
    const accountPk = acc.rows[0]!.account_pk;

    await db.query(
      `insert into account_api_keys (account_pk, secret_plain, fingerprint)
       values ($1, 'ct', 'fp-1')`,
      [accountPk]
    );
    await db.query(`insert into model_aliases (alias) values ('tmp-alias')`);
    await db.query(
      `insert into alias_bindings (alias, account_pk, real_model)
       values ('tmp-alias', $1, 'm-1')`,
      [accountPk]
    );
    await db.query(
      `insert into model_catalog (account_pk, real_model, display_name, last_seen_at)
       values ($1, 'm-1', 'M1', now())`,
      [accountPk]
    );

    const before = await countOrphans(accountPk);
    expect(before).toEqual({ keys: 1, bindings: 1, catalog: 1 });

    await db.query(`delete from accounts where account_pk = $1`, [accountPk]);

    const after = await countOrphans(accountPk);
    expect(after).toEqual({ keys: 0, bindings: 0, catalog: 0 });

    await db.query(`delete from model_aliases where alias = 'tmp-alias'`);
  });

  it('插入不存在的 account_pk 会被外键拒绝', async () => {
    await expect(
      db.query(
        `insert into account_api_keys (account_pk, secret_plain, fingerprint)
         values ('00000000-0000-0000-0000-000000000000', 'ct', 'fp-x')`
      )
    ).rejects.toThrow();
  });
});

describe('唯一约束真实生效（RV-20 / RV-23 的运行时验证）', () => {
  it('同一 secret_hash 不能登记两条', async () => {
    await db.query(
      `insert into client_api_keys (name, secret_hash) values ('k1', 'hash-dup')`
    );
    await expect(
      db.query(`insert into client_api_keys (name, secret_hash) values ('k2', 'hash-dup')`)
    ).rejects.toThrow();
    await db.query(`delete from client_api_keys where secret_hash = 'hash-dup'`);
  });

  it('request_stats_minute 唯一键含 usage_mode：同分钟不同口径可共存，同口径不行', async () => {
    const base = `insert into request_stats_minute
      (bucket_utc, model, account_pk, client_key_pk, key_pk, usage_mode)
      values
      ('2026-11-06T00:00:00Z','m','11111111-1111-1111-1111-111111111111',
       '22222222-2222-2222-2222-222222222222','33333333-3333-3333-3333-333333333333', $1)`;

    // 三种口径各插一条：都应成功（证明 usage_mode 真的进了唯一键）
    for (const mode of ['native', 'estimated', 'unknown']) {
      await db.query(base, [mode]);
    }
    const n = await db.query<{ count: string }>(
      `select count(*)::text as count from request_stats_minute where model = 'm'`
    );
    expect(Number(n.rows[0].count)).toBe(3);

    // 同一口径重复插入：必须被拦
    await expect(db.query(base, ['native'])).rejects.toThrow();

    await db.query(`delete from request_stats_minute where model = 'm'`);
  });

  it('alias_bindings 同 (alias, account, real_model) 不可重复', async () => {
    const acc = await db.query<{ account_pk: string }>(
      `insert into accounts (name, provider_type) values ('tmp-acc2', 'x') returning account_pk`
    );
    const pk = acc.rows[0]!.account_pk;
    await db.query(`insert into model_aliases (alias) values ('tmp-alias2')`);
    await db.query(
      `insert into alias_bindings (alias, account_pk, real_model) values ('tmp-alias2', $1, 'm')`,
      [pk]
    );
    await expect(
      db.query(
        `insert into alias_bindings (alias, account_pk, real_model) values ('tmp-alias2', $1, 'm')`,
        [pk]
      )
    ).rejects.toThrow();
    // cascade 清理
    await db.query(`delete from accounts where account_pk = $1`, [pk]);
    await db.query(`delete from model_aliases where alias = 'tmp-alias2'`);
  });
});

describe('默认值真实生效（默认全停 / 默认三态 / 默认零计数）', () => {
  it('plugin_registry.enabled 默认 false', async () => {
    const r = await db.query<{ enabled: boolean }>(
      `insert into plugin_registry (plugin_id, version, permissions)
       values ('p1', '0.1.0', '{}') returning enabled`
    );
    expect(r.rows[0]!.enabled).toBe(false);
    await db.query(`delete from plugin_registry where plugin_id = 'p1'`);
  });

  it('request_logs.usage_mode 默认 native，且没有正文字段可写', async () => {
    const r = await db.query<{ usage_mode: string }>(
      `insert into request_logs (trace_id, started_at) values ('tr-x', now()) returning usage_mode`
    );
    expect(r.rows[0]!.usage_mode).toBe('native');

    // 试着写一个正文字段：库结构上根本不存在，必须报错
    await expect(
      db.query(`update request_logs set request_body = 'leak' where trace_id = 'tr-x'`)
    ).rejects.toThrow();

    await db.query(`delete from request_logs where trace_id = 'tr-x'`);
  });

  it('request_logs.request_shape 可存 JSONB 画像并可按键查询', async () => {
    await db.query(
      `insert into request_logs (trace_id, started_at, request_shape)
       values ('tr-shape', now(), $1)`,
      [JSON.stringify({ msg_count: 4, role_seq: 'system,user,assistant', text_bytes: 1200 })]
    );
    const r = await db.query<{ msg_count: number }>(
      `select (request_shape->>'msg_count')::int as msg_count
       from request_logs where trace_id = 'tr-shape'`
    );
    expect(r.rows[0]!.msg_count).toBe(4);
    await db.query(`delete from request_logs where trace_id = 'tr-shape'`);
  });
});

describe('原子计数 SQL 在真实 PG 上语义正确（串行口径）', () => {
  /**
   * 注意：这里验证的是 upsert 语句本身的增量语义（+1 累积而非覆盖），
   * **不是**并发原子性。并发需要多连接，PGlite 单连接做不到，属 M1 验收项。
   */
  it('onConflictDoUpdate 语义：同键累加而非覆盖', async () => {
    const bucket = '2026-11-06T01:00:00Z';
    const args = ['11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
      '33333333-3333-3333-3333-333333333333'];

    const upsert = `insert into request_stats_minute
        (bucket_utc, model, account_pk, client_key_pk, key_pk, usage_mode, requests, success)
        values ($1, 'm', $2, $3, $4, 'native', 1, 1)
      on conflict (bucket_utc, model, account_pk, client_key_pk, key_pk, usage_mode)
      do update set
        requests = request_stats_minute.requests + 1,
        success  = request_stats_minute.success  + 1`;

    for (let i = 0; i < 5; i += 1) await db.query(upsert, [bucket, ...args]);

    const r = await db.query<{ requests: string; success: string }>(
      `select requests::text, success::text from request_stats_minute
       where bucket_utc = $1 and model = 'm'`,
      [bucket]
    );
    expect(r.rows).toHaveLength(1);
    expect(Number(r.rows[0]!.requests)).toBe(5);
    expect(Number(r.rows[0]!.success)).toBe(5);

    await db.query(`delete from request_stats_minute where model = 'm'`);
  });
});

async function countOrphans(accountPk: string) {
  const q = async (table: string) => {
    const r = await db.query<{ count: string }>(
      `select count(*)::text as count from ${table} where account_pk = $1`,
      [accountPk]
    );
    return Number(r.rows[0]!.count);
  };
  return { keys: await q('account_api_keys'), bindings: await q('alias_bindings'), catalog: await q('model_catalog') };
}
