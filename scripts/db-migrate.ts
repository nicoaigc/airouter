#!/usr/bin/env tsx
/**
 * 执行迁移：`pnpm db:migrate`
 *
 * 为什么不直接在启动时自动迁移：
 * 「启动即改结构」是不可回滚的副作用，且多实例并存时会互相踩。
 * 迁移必须是显式动作 —— 启动服务与改数据库是两件事。
 *
 * 与测试共用 storage 的 runMigrations()，保证「测试里能跑通」
 * 与「线上能跑通」是同一套解析逻辑。本脚本不直接依赖 drizzle，
 * 那是 storage 的内部实现，绕过包边界会让依赖方向失控。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createPgDatabase,
  runMigrations,
  countPublicTables,
  EXPECTED_TABLES,
} from '@airouter/storage';

const dsn = process.env.DATABASE_URL;
if (!dsn) {
  console.error('[db:migrate] 缺少 DATABASE_URL');
  console.error('  例：DATABASE_URL=postgres://airouter:airouter@127.0.0.1:5433/airouter');
  process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const drizzleDir = join(here, '..', 'packages', 'storage', 'drizzle');

const files = readdirSync(drizzleDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

if (files.length === 0) {
  console.error('[db:migrate] 没有找到迁移文件:', drizzleDir);
  process.exit(2);
}

const handle = createPgDatabase({ connectionString: dsn });

try {
  // 先探连通性，给出可操作的错误而不是堆栈
  const alive = await handle.ping();
  if (!alive) {
    console.error('[db:migrate] 连不上数据库:', handle.describe());
    console.error('  检查：PG 是否启动 / 端口是否为 5433 / 账号密码是否正确');
    process.exit(1);
  }

  console.log('[db:migrate] 目标:', handle.describe());
  for (const file of files) {
    const sqlText = readFileSync(join(drizzleDir, file), 'utf8');
    const n = await runMigrations(handle.db, sqlText);
    console.log(`[db:migrate] ${file}: ${n} 条语句已执行`);
  }

  // 迁移后自检：表数必须对得上，否则说明 DDL 漂移
  const actual = await countPublicTables(handle.db);
  const expected = EXPECTED_TABLES.length;
  if (actual !== expected) {
    console.error(`[db:migrate] 表数不符：期望 ${expected}，实际 ${actual}`);
    console.error('  说明 drizzle-kit generate 漏跑，或迁移文件与 schema 已漂移');
    process.exit(1);
  }
  console.log(`[db:migrate] 完成，public schema 共 ${actual} 张表（与 schema 一致）`);
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error('[db:migrate] 失败:', msg);
  // 已存在的表会报 duplicate，属「重复执行」而非真失败，提示而非静默
  if (/already exists/i.test(msg)) {
    console.error('  看起来迁移已执行过。重建请先 drop schema，或改用增量迁移。');
  }
  process.exit(1);
} finally {
  await handle.close();
}
