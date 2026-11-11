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

export interface PgliteOptions {
  /** 传 'memory://' 为纯内存；传目录路径则持久化。 */
  dataDir?: string;
}

/** 测试驱动：PGlite（内存 PG）。仅用于测试与离线环境。 */
export function createPgliteDatabase(options: PgliteOptions = {}): DatabaseHandle {
  const client = new PGlite(options.dataDir ?? 'memory://');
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
    describe: () => 'pglite (memory)',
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
] as const;

export async function truncateAllTables(db: Database): Promise<void> {
  await db.execute(
    rawSql.raw(`truncate table ${TRUNCATE_ORDER.join(', ')} restart identity cascade`)
  );
}

