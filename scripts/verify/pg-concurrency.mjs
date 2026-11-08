#!/usr/bin/env node
/**
 * 配额硬预占的**真实并发原子性**验证（P8 / FR-15）。
 *
 * 为什么不能只靠 PGlite 集成测试：
 *   PGlite 是编译成 WASM 的 PostgreSQL，单连接串行执行。它能证明
 *   "条件 UPSERT 的语句语义正确"，但证明不了"40 个连接同时抢 5 个名额
 *   时不会超发"。后者才是预占要解决的问题，必须多连接真库。
 *
 * 环境：
 *   docker compose up -d postgres            # 5433，见 docker-compose.yml
 *   node scripts/verify/pg-concurrency.mjs   # 或 tsx（本脚本纯 JS，无需转译）
 *   DATABASE_URL=postgresql://... node scripts/verify/pg-concurrency.mjs
 *
 * 脚本在独立 schema 里建表、验证、删除，不碰 public 下任何业务数据。
 * 连不上库时以退出码 2 结束（环境未就绪），与"验证失败"（退出码 1）区分开 ——
 * 否则 CI 会把"没起数据库"误读成"原子性有 bug"。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DRIZZLE_DIR = resolve(ROOT, 'packages/storage/drizzle');
const DATABASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://airouter:airouter@127.0.0.1:5433/airouter';

const CONNECTIONS = Number(process.env.CONNECTIONS ?? 40);
const ROUNDS = Number(process.env.ROUNDS ?? 10);
const LIMIT = Number(process.env.LIMIT ?? 5);
const KEY_PK = '55555555-5555-5555-5555-555555555555';

/** pg 是 packages/storage 的依赖，pnpm 不会在仓库根建符号链接。 */
const requireFromStorage = createRequire(resolve(ROOT, 'packages/storage/src/db.ts'));
let Client;
try {
  ({ Client } = requireFromStorage('pg'));
} catch {
  console.error('[pg-concurrency] 无法加载 pg 驱动；请在仓库根执行 pnpm install');
  process.exit(2);
}

function migrationStatements() {
  const files = readdirSync(DRIZZLE_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  return files
    .flatMap((f) => readFileSync(resolve(DRIZZLE_DIR, f), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean));
}

/** 与 packages/storage/src/quota-repo.ts 的 reserveQuotaSlot 保持同一条 SQL。 */
const RESERVE_SQL = `
  insert into quota_reservations (key_pk, window_start, reserved)
  values ($1::uuid, $2, 1)
  on conflict (key_pk, window_start) do update
    set reserved = quota_reservations.reserved + 1
    where quota_reservations.reserved < $3
  returning reserved
`;

const schema = `conc_${Date.now().toString(36)}`;
const clients = [];
let bootstrap;

function fail(msg, code) {
  console.error(`[pg-concurrency] ${msg}`);
  process.exitCode = code;
}

try {
  bootstrap = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 3000 });
  await bootstrap.connect();
} catch (err) {
  console.error('[pg-concurrency] 环境未就绪：无法连接真实 PostgreSQL');
  console.error(`  ${DATABASE_URL.replace(/:[^:@/]+@/, ':***@')}`);
  console.error(`  原因：${err.message}`);
  console.error('  准备：docker compose up -d postgres（端口 127.0.0.1:5433）');
  console.error('  本项验证**未执行**，不得据此宣称并发原子性已通过。');
  process.exit(2);
}

try {
  await bootstrap.query(`create schema "${schema}"`);

  const statements = migrationStatements();
  for (const sql of statements) await bootstrap.query(sql);
  console.log(`[pg-concurrency] 已在 schema ${schema} 执行 ${statements.length} 条迁移语句`);

  for (let i = 0; i < CONNECTIONS; i += 1) {
    const c = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
    await c.connect();
    // 每个连接独立设置 search_path，保证并发写的是同一张临时表
    await c.query(`set search_path to "${schema}"`);
    clients.push(c);
  }
  await bootstrap.query(`set search_path to "${schema}"`);
  console.log(`[pg-concurrency] ${clients.length} 个独立连接就绪；每轮 ${LIMIT} 个名额 / ${clients.length} 并发，共 ${ROUNDS} 轮`);

  const results = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    const windowStart = new Date(Date.UTC(2026, 10, 6, 3, 0, 0) + round * 3_600_000);
    const outcomes = await Promise.all(
      clients.map((c) => c.query(RESERVE_SQL, [KEY_PK, windowStart, LIMIT]))
    );
    const granted = outcomes.filter((r) => r.rowCount === 1).length;
    const final = await bootstrap.query(
      'select reserved::text from quota_reservations where key_pk = $1 and window_start = $2',
      [KEY_PK, windowStart]
    );
    const reserved = Number(final.rows[0]?.reserved ?? '-1');
    results.push({ round: round + 1, granted, reserved });
  }

  console.log('\n── 每轮结果 ──');
  for (const r of results) {
    console.log(`  第 ${String(r.round).padStart(2)} 轮：granted=${r.granted}  reserved=${r.reserved}`);
  }

  const bad = results.filter((r) => r.granted !== LIMIT || r.reserved !== LIMIT);
  console.log('\n══════════════════════════════════════════════════');
  if (bad.length > 0) {
    fail(`并发原子性验证失败：${bad.length}/${ROUNDS} 轮超发或少发`, 1);
  } else {
    console.log(`✓ 通过：${ROUNDS} 轮 × ${CONNECTIONS} 并发，每轮恰好 ${LIMIT} 个名额，无超发`);
  }
  console.log('══════════════════════════════════════════════════');
} catch (err) {
  fail(`验证过程异常：${err.message}`, 1);
} finally {
  for (const c of clients) {
    try { await c.end(); } catch { /* 关闭失败不再掩盖原始结论 */ }
  }
  try {
    await bootstrap.query(`drop schema if exists "${schema}" cascade`);
  } catch (err) {
    console.error(`[pg-concurrency] 清理 schema 失败：${err.message}`);
  }
  try { await bootstrap.end(); } catch { /* 同上 */ }
}
