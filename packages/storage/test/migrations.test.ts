/**
 * 迁移执行器（D-54）。
 *
 * ── 这里锁的是什么 ──
 * 原先的启动逻辑是「库里有表 → 跳过全部迁移」，于是**库建好之后新增的
 * 迁移永远不跑**：加列、加表都不生效，而启动日志还理直气壮地说
 * "已有 14 张表，跳过迁移"。
 *
 * 我加 `request_logs` 的四列时就撞上了：迁移文件生成了、代码改了，
 * 启动后一读日志直接 500（列不存在），却没有任何地方提示迁移没跑。
 *
 * 换成逐文件记账之后，有三件事必须钉死：
 *   1. 新库：全部跑一遍
 *   2. 老库（有表、无记账）：**不能重放**已有迁移，否则第一条
 *      `CREATE TABLE` 就撞 already exists，启动直接失败
 *   3. 老库 + 一条新增迁移：老的那些跳过，**新的那条必须跑**
 *
 * 第 3 条是最容易写错的：第一版用"从后往前找建表痕迹"判断基线，
 * 结果纯 `ALTER TABLE` 型的迁移（0004/0005/0006）不建表，
 * 从痕迹根本推不出它跑没跑过，于是被当成未应用重跑 → 又挂在
 * `column already exists` 上。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { sql as rawSql } from 'drizzle-orm';
import {
  applyMigrations,
  createPgliteDatabase,
  loadMigrationSql,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));
const { files } = loadMigrationSql(DRIZZLE_DIR);
const readSql = (name: string): string => readFileSync(`${DRIZZLE_DIR}${name}`, 'utf8');

let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
}, 60_000);

afterAll(async () => {
  await handle.close();
});

/** 每个用例都用独立 schema 前缀隔离，避免互相看到彼此的记账 */
async function resetDb(): Promise<void> {
  await db.execute(rawSql.raw('DROP SCHEMA public CASCADE'));
  await db.execute(rawSql.raw('CREATE SCHEMA public'));
}

describe('A. 空库', () => {
  it('全部迁移都跑，且每条都记进 schema_migrations', async () => {
    await resetDb();
    const r = await applyMigrations(db, files, readSql);

    expect(r.applied).toEqual(files);
    expect(r.skipped).toEqual([]);

    const rows = await db.execute(rawSql.raw('SELECT "name" FROM "schema_migrations"'));
    const names = (rows.rows as Array<{ name: string }>).map((x) => x.name).sort();
    expect(names).toEqual([...files].sort());
  });

  it('再跑一次：一条都不执行', async () => {
    const r = await applyMigrations(db, files, readSql);
    expect(r.applied).toEqual([]);
    expect(r.skipped).toEqual(files);
  });
});

describe('B. 老库（有表、无记账）', () => {
  /**
   * 造一个"迁移已经跑过、但记账表不存在"的状态 —— 这正是本次升级时
   * 线上每个库的样子。
   */
  async function seedLegacy(): Promise<void> {
    await resetDb();
    /** 先正常跑一遍，再把记账抹掉：效果留在库里，痕迹没了 */
    await applyMigrations(db, files, readSql);
    await db.execute(rawSql.raw('DROP TABLE "schema_migrations"'));
  }

  /**
   * 丢账本后重放时仍会真的执行的两条：0007 是幂等建表，0013 是幂等
   * 数据 UPDATE（msmoli → modelscope），都没有 DDL 可撞 already-exists。
   */
  const RERUNNABLE = ['0007_illegal_bedlam.sql', '0013_rename_msmoli_to_modelscope.sql'];

  it('不重放已有迁移，也不因 already exists 失败', async () => {
    await seedLegacy();

    const r = await applyMigrations(db, files, readSql);
    /**
     * 关键断言：**没有任何一条真正执行成功**。
     *
     * 为什么不是 `applied === []`：`0007` 是 `CREATE TABLE IF NOT EXISTS
     * "schema_migrations"`，而 seedLegacy 刚把那张表删了 —— 所以它是
     * "真的可以执行"的（幂等建表）。这是正确行为：删了记账表就等于
     * 丢了账本，重建它不该需要特殊照顾。
     *
     * 真正的判据是：**其余每一条都必须走 already-exists 分支**，
     * 而不是被真跑一遍。若实现是"记账表空就全跑"，第一条
     * `CREATE TABLE "account_api_keys"` 会直接抛错，用例就挂在这里。
     */
    expect(r.applied).toEqual(RERUNNABLE);
    expect(r.skipped).toEqual(files.filter((f) => !RERUNNABLE.includes(f)));
    expect(r.baselined).toBe(true);
  });

  it('老库之后新增一条迁移时，只有新的那条被执行', async () => {
    await seedLegacy();

    /**
     * 造一条"新迁移"：只加一列，不建表 —— 这正是 0004/0005/0006 的形状，
     * 也是第一版基线逻辑栽跟头的地方（从建表痕迹推不出它跑没跑过）。
     */
    const NEW = '9999_test_add_column.sql';
    const extra = { [NEW]: 'ALTER TABLE "accounts" ADD COLUMN "tmp_probe" text' };

    const r = await applyMigrations(
      db,
      [...files, NEW],
      (name) => extra[name as keyof typeof extra] ?? readSql(name),
    );

    /**
     * 老的全部跳过，只有新增的那条 applied。
     *
     * `0007` / `0013` 会跟着一起 applied（幂等建表 / 幂等数据 UPDATE），
     * 而 seedLegacy 把记账表删了，所以它们确实"可以执行"。
     * 这条用例要验的是 **ALTER 型新迁移**能被识别为未应用并执行 ——
     * 这两条的存在不干扰这个判据，所以断言写成"NEW 必须在 applied 里"。
     */
    expect(r.skipped).toEqual(files.filter((f) => !RERUNNABLE.includes(f)));
    expect(r.applied).toContain(NEW);

    /** 效果真的落在库里了，不只是记账 */
    const cols = await db.execute(rawSql.raw(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'accounts' AND column_name = 'tmp_probe'`,
    ));
    expect(cols.rows).toHaveLength(1);
  });
});

describe('C. 失败处理', () => {
  it('真实错误必须抛出，不能吞掉后继续启动', async () => {
    await resetDb();
    /**
     * 一条**必然失败又不是 already exists** 的 SQL。
     * 吞掉它的后果是启动继续、用一个结构不对的库提供服务 ——
     * 表现为各种莫名其妙的 500，而根因在启动时就被藏起来了。
     */
    const BAD = '9998_test_bad.sql';
    await expect(
      applyMigrations(db, [BAD], () => 'SELECT * FROM table_that_does_not_exist'),
    ).rejects.toThrow(/migration 9998_test_bad\.sql failed/);

    /** 失败的那条不能被记账，否则下次启动会跳过它 */
    const rows = await db.execute(rawSql.raw(
      `SELECT "name" FROM "schema_migrations" WHERE "name" = '${BAD}'`,
    ));
    expect(rows.rows).toHaveLength(0);
  });
});
