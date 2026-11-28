/**
 * 数据库连接（M1 基础设施）。
 *
 * 两种驱动，同一套 Drizzle 类型：
 *   node-postgres —— 生产/本地开发，指向真实 PG（docker-compose 的 5433）
 *   pglite        —— 测试与无 PG 环境，真实 PostgreSQL 编译成 WASM
 *
 * 为什么需要 pglite 分支：M1 的每一条功能都要写库，
 * 没有库就只能写"纯函数 + 假断言"——RV-13 已经证明那会漏掉真实写库错误。
 * PGlite 让"迁移可执行 / 外键级联 / 唯一约束"能在任何机器上被验证。
 *
 * 边界：PGlite 是单连接串行，**不能验证并发原子性**。那类断言必须跑真 PG。
 */
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { sql as rawSql } from 'drizzle-orm';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import * as schema from './schema';

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  db: Database;
  /** 就绪探针：真实执行一次查询，不复用缓存状态。 */
  ping: () => Promise<boolean>;
  close: () => Promise<void>;
  /** 仅供诊断，不含连接串中的密码。 */
  describe: () => string;
  /**
   * PGlite 独有：导出整个数据目录的 gzip 快照（原子写由调用方负责）。
   * node-postgres 句柄没有此方法 —— 生产库备份走专门的 PG 工具链。
   */
  snapshot?: () => Promise<Uint8Array>;
}

/** 抹掉 DSN 里的密码，避免进日志（NFR-02）。 */
function redactDsn(dsn: string): string {
  try {
    const u = new URL(dsn);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(invalid dsn)';
  }
}

export interface PgOptions {
  connectionString: string;
  /** 连接池上限。单人应用并发很低，默认 5 足够。 */
  max?: number;
  /** 连接超时，避免 PG 未启动时挂住启动流程。 */
  connectionTimeoutMillis?: number;
}

/**
 * 生产驱动：连接池 + Drizzle。
 * 注意不在此处执行迁移——迁移由 `pnpm db:migrate` 显式触发，
 * 避免"启动即改结构"这种不可回滚的副作用。
 */
export function createPgDatabase(options: PgOptions): DatabaseHandle {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max ?? 5,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 3_000,
  });

  const db = drizzlePg(pool, { schema });

  return {
    db,
    async ping() {
      try {
        const client = await pool.connect();
        try {
          await client.query('select 1');
          return true;
        } finally {
          client.release();
        }
      } catch {
        return false;
      }
    },
    async close() {
      await pool.end();
    },
    describe: () => redactDsn(options.connectionString),
  };
}

/**
 * PGlite 实例的最小构造签名。自愈流程先用它探测并恢复，再回到这里
 * 建立正式句柄；注入进来是为了让测试与生产共用同一条装配路径。
 */
export type PgliteFactory = (dataDir: string, loadDataDir?: Blob) => PGlite;

export interface PgliteOptions {
  /** 传 'memory://' 为纯内存；传目录路径则持久化。 */
  dataDir?: string;
  /**
   * 覆盖实例构造。生产不传（走 `new PGlite`）；
   * `dev-fullstack` 的自愈路径用它复用恢复后的目录，不另起连接。
   */
  factory?: PgliteFactory;
}

/** 测试驱动：PGlite（内存 PG）。仅用于测试与离线环境。 */
export function createPgliteDatabase(options: PgliteOptions = {}): DatabaseHandle {
  const make = options.factory ?? ((dir: string, load?: Blob) => new PGlite(dir, load ? { loadDataDir: load } : {}));
  const client = make(options.dataDir ?? 'memory://');
  const db = drizzlePglite(client, { schema }) as unknown as Database;

  return {
    db,
    async ping() {
      try {
        await client.query('select 1');
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      await client.close();
    },
    describe: () => (options.dataDir ? `pglite (${options.dataDir})` : 'pglite (memory)'),
    async snapshot() {
      const file = await client.dumpDataDir();
      return new Uint8Array(await file.arrayBuffer());
    },
  };
}

/**
 * 按顺序执行迁移 SQL 文件。
 *
 * 放在 storage 包内而不是各测试各写一遍：迁移拆分规则
 * （`--> statement-breakpoint`）是 drizzle-kit 的输出格式，
 * 属于本包的知识，调用方不该重复实现——否则格式一变，
 * 每个测试文件都得跟着改，且必然有人漏改。
 */
export async function runMigrations(db: Database, sqlText: string): Promise<number> {
  const statements = sqlText
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) await db.execute(rawSql.raw(stmt));
  return statements.length;
}

/**
 * 读取迁移目录下的全部 .sql 并按文件名排序拼成一次执行。
 *
 * 为什么不让调用方写死文件名：drizzle-kit 生成的名字是随机的
 * （0000_slimy_gunslinger.sql 这种），每次重新生成都会变。
 * 测试里硬编码文件名，一重新生成就全挂 —— 而这个失败与业务无关，
 * 属于纯粹的维护噪音。
 */
export function loadMigrationSql(drizzleDir: string): { files: string[]; sqlText: string } {
  const files = readdirSync(drizzleDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const sqlText = files
    .map((f) => readFileSync(join(drizzleDir, f), 'utf8'))
    .join('\n--> statement-breakpoint\n');
  return { files, sqlText };
}

/**
 * 迁移后自检：public schema 的表数。
 *
 * 存在的意义：迁移「没报错」不等于「结构对」。DDL 漂移（漏 generate）
 * 时语句照样执行成功，只是少建表。把表数取出来让调用方断言，
 * 比事后靠业务报错才发现要好。
 */
export async function countPublicTables(db: Database): Promise<number> {
  const res = await db.execute<{ count: string }>(
    rawSql.raw(`select count(*)::text as count from pg_tables where schemaname = 'public'`)
  );
  return Number(res.rows[0]?.count ?? '0');
}

/**
 * 清空全部业务表（保留结构），供测试在用例间重置状态。
 *
 * 放在 storage 而不是各测试各写一遍 SQL：表清单是 schema 的知识，
 * 新增一张表却漏改进某个测试的清表语句，会造成"上一条用例的残留数据
 * 让断言意外通过"这种最难查的假绿。清单只维护一处，就不会漏。
 *
 * 顺序不重要（用 cascade），但仍按依赖倒序列出以便阅读。
 */
const TRUNCATE_ORDER = [
  'request_stats_minute',
  'request_logs',
  'operation_traces',
  'model_catalog_sync_runs',
  'model_catalog',
  'alias_bindings',
  'model_aliases',
  'account_api_keys',
  'client_api_keys',
  'accounts',
  'provider_types',
  'plugin_registry',
  'plugin_credentials',
  'plugin_checkin_results',
  'plugin_update_checks',
] as const;

export async function truncateAllTables(db: Database): Promise<void> {
  await db.execute(
    rawSql.raw(`truncate table ${TRUNCATE_ORDER.join(', ')} restart identity cascade`)
  );
}


/**
 * 逐文件应用迁移，**只跑没跑过的那些**（D-54）。
 *
 * ── 为什么需要它，而不是继续用 `runMigrations(sqlText)` ──
 * 那个函数把全部 SQL 拼成一串无条件执行。它只在**空库**上成立：
 *
 *   `dev-fullstack.ts` 原先判断"库里有表 → 跳过全部迁移"，
 *   于是库建好之后，**后来新增的迁移永远不跑**：
 *   加列、加表都不生效，而启动日志仍然说"已有 14 张表，跳过迁移"。
 *
 * 我加 `request_logs` 四列时就撞上了：迁移生成了、代码改了，
 * 启动后一读日志直接 500（列不存在），却没有任何地方提示迁移没跑。
 *
 * 而"每次全跑一遍"也不行 —— 那些 SQL 都不幂等
 * （`CREATE TABLE` 无 `IF NOT EXISTS`、还有 `DROP INDEX`）。
 *
 * ── 记账口径 ──
 * 按**文件名**记账，而不是内容哈希：文件名带序号，顺序就是执行顺序，
 * 语义天然稳定；而内容哈希会因为"重新 generate 时格式微调"而误判成新迁移，
 * 导致一次无意义的重复执行。
 *
 * 第一次运行时 `schema_migrations` 还不存在，所以先建表 ——
 * 用 `IF NOT EXISTS`，这一步自己必须幂等。
 */
export async function applyMigrations(
  db: Database,
  files: string[],
  readSql: (name: string) => string,
): Promise<{ applied: string[]; skipped: string[]; baselined?: boolean }> {
  /**
   * 记账表自身用 IF NOT EXISTS 建。
   *
   * 它不在任何 drizzle 迁移文件里 —— 那些文件是在它存在之前生成的，
   * 让它依赖迁移文件会形成"先有鸡还是先有蛋"：表不存在就无法记账，
   * 无法记账就无法判断该不该跑建表那条迁移。
   */
  await db.execute(rawSql.raw(`
    CREATE TABLE IF NOT EXISTS "schema_migrations" (
      "name" text PRIMARY KEY,
      "applied_at" timestamptz NOT NULL DEFAULT now()
    )
  `));

  const done = await db.execute(rawSql.raw(`SELECT "name" FROM "schema_migrations"`));
  const seen = new Set(
    (done.rows as Array<{ name: string }>).map((r) => r.name),
  );

  /**
   * ── 老库首次启用记账：靠"试探执行"对齐基线 ──
   *
   * 判据不能是"建表痕迹"：`ALTER TABLE ADD COLUMN` 型迁移（0004/0005/0006）
   * 不建表，从建表痕迹根本推不出它们跑没跑过 —— 我第一版就是这么写的，
   * 结果 0004 被当成未应用重跑，撞在 `column already exists` 上启动失败。
   *
   * 也不能靠"表数 > 0 就把全部迁移记为已应用"：那会把**这次新增的**
   * 0006 一起吞掉，新列永远加不上，又回到"看起来跑了其实没跑"。
   *
   * 可行且诚实的做法：逐条**试探执行**。
   *   · 成功 → 这条确实没跑过，记账
   *   · 报"already exists" → 这条早就跑过了，记账但不算新应用
   *   · 其它错误 → 真实失败，抛出去
   *
   * 这样对老库、新库、半新半旧的库都是同一套逻辑，不需要猜。
   * 代价是老库首次启动会为每条已应用的迁移付一次"预期内的失败"，
   * 每条只有几毫秒，而且只发生一次。
   */
  let baselined = false;
  const applied: string[] = [];
  const skipped: string[] = [];

  /**
   * `duplicate_column` / `duplicate_table` / `duplicate_object` 都是
   * PostgreSQL 对"已经做过"的信号（SQLSTATE 42P07 / 42701 / 42710）。
   * 用 code 判而不是匹配错误文本：文本会随语言环境变化（本机就是中文）。
   */
  const ALREADY_DONE = new Set(['42P07', '42701', '42710', '42P16']);
  const isAlreadyDone = (err: unknown): boolean => {
    const e = err as { code?: string; cause?: { code?: string }; message?: string };
    const code = e.code ?? e.cause?.code;
    if (code && ALREADY_DONE.has(code)) return true;
    /**
     * PGlite 有时把 PG 错误包在 `cause` 里且不带 code，只带英文消息。
     * 这一支是兜底 —— 但它**只认非常具体的短语**，不能放宽成
     * "包含 exists"，否则真实的"表被别的对象依赖"也会被误判成已应用。
     */
    const msg = e.message ?? '';
    return /already exists/i.test(msg) && /(table|column|index|constraint|relation)/i.test(msg);
  };

  for (const name of files) {
    if (seen.has(name)) {
      skipped.push(name);
      continue;
    }
    /**
     * 单个文件的语句逐条执行、**整文件一个事务**。
     *
     * 部分成功比全失败更难收拾：`ADD COLUMN a` 成功、`ADD COLUMN b` 失败时，
     * 库处于"一半新一半旧"，而记账表里没有这条记录 —— 下次启动重跑，
     * 撞在已经加过的 `a` 上再次失败，永远修不好。
     */
    const statements = readSql(name)
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);

    let alreadyDone = false;
    try {
      await db.execute(rawSql.raw('BEGIN'));
      for (const stmt of statements) await db.execute(rawSql.raw(stmt));
      await db.execute(rawSql.raw(
        `INSERT INTO "schema_migrations" ("name") VALUES ('${name.replace(/'/g, "''")}')`,
      ));
      await db.execute(rawSql.raw('COMMIT'));
    } catch (err) {
      await db.execute(rawSql.raw('ROLLBACK')).catch(() => undefined);
      if (!isAlreadyDone(err)) {
        /**
         * 真实失败必须**抛出去**。
         *
         * 吞掉的话启动会继续，然后用一个结构不对的库提供服务 ——
         * 表现为各种莫名其妙的 500（列不存在），而根因在启动时就被藏起来了。
         */
        throw new Error(`migration ${name} failed: ${(err as Error).message}`);
      }
      /** 已经做过了：记为已应用，继续下一条 */
      alreadyDone = true;
      baselined = true;
      await db.execute(rawSql.raw(
        `INSERT INTO "schema_migrations" ("name") VALUES ('${name.replace(/'/g, "''")}')`
          + ' ON CONFLICT DO NOTHING',
      ));
    }
    if (alreadyDone) skipped.push(name);
    else applied.push(name);
  }

  return { applied, skipped, ...(baselined ? { baselined: true } : {}) };
}
