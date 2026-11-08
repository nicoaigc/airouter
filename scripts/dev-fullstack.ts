/**
 * 全栈本地启动：后端（PGlite 内存库）+ 前端 dev server。
 *
 * 用途有两个：
 *  1. 手动看界面：`pnpm dev:full` 然后开 127.0.0.1:39001
 *  2. 给 `scripts/verify/web-e2e.mjs` 提供可复现的测试环境（需加 `--seed`）
 *
 * 注意这是**开发/验证用**：库是内存 PGlite，进程退出数据即消失。
 * 生产走 `pnpm db:migrate` + `pnpm dev`（真 PG）。
 *
 * **默认不写任何演示数据。** 空库启动，界面会显示空态。
 * 需要演示数据时显式加 `--seed`：
 *
 *   pnpm dev:full --seed
 *
 * 为什么改成默认不写：每次启动都塞 3 个供应商 + 6 条请求，
 * 会让使用者分不清"界面上的数字是系统里的真实数据还是脚本编的"。
 * 一个看起来有内容的空系统，比一个诚实的空系统更容易误导。
 */
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { buildApp } from '@airouter/api';
import { createPgliteDatabase, runMigrations, loadMigrationSql } from '@airouter/storage';

// 注意：本文件在 scripts/ 下，迁移目录在仓库根的 packages/ 下。
// 写成 './packages/...' 会解析成 scripts/packages/... —— 启动即 ENOENT。
const DIR = fileURLToPath(new URL('../packages/storage/drizzle/', import.meta.url));
const WEB_DIR = fileURLToPath(new URL('../apps/web', import.meta.url));

const withSeed = process.argv.includes('--seed');

const h = createPgliteDatabase();
const { sqlText } = loadMigrationSql(DIR);
await runMigrations(h.db, sqlText);

if (withSeed) {
  /**
   * 动态 import 而不是顶层 import：
   * 不带 --seed 时这段代码根本不该被加载，
   * 也让"演示数据"与"启动脚本"在物理上分离 —— 想删掉演示数据时
   * 只需删掉这个文件，不必在启动逻辑里翻找。
   */
  const { seedDemo } = await import('./seed-demo');
  const r = await seedDemo(h.db);
  console.log('SEEDED=1');
  console.log('CLIENT_KEY=' + r.clientKeySecret);
  console.log(`  演示供应商 ${r.accounts.length} 个，全部为虚构数据（密钥形如 sk-*-demo-*）`);
} else {
  console.log('SEEDED=0');
  console.log('  空库启动。需要演示数据请加 --seed');
}

/**
 * readiness 必须接真实探针。
 *
 * 不传的话 `/ready` 会报 `database: not_configured` → 503 degraded，
 * 而库其实是通的。这属于**误报**，比不报还糟：
 * 看 `/ready` 的人会去查数据库连接，而问题在启动脚本漏了一个参数。
 * 生产入口 packages/app/src/server.ts 一直传了这个探针，
 * 只有这个开发脚本漏了 —— 说明"两处入口各自装配"本身就是隐患。
 */
const app = await buildApp({
  logger: false,
  database: h.db,
  readiness: { database: () => h.ping() },
});
await app.listen({ port: 39000, host: '127.0.0.1' });
console.log('backend listening on 127.0.0.1:39000');

// 启动前端 dev server
const web = spawn('npx', ['vite', '--port', '39001'], {
  cwd: WEB_DIR,
  stdio: 'pipe',
  shell: true,
});
web.stdout.on('data', (d) => process.stdout.write('[web] ' + String(d)));
web.stderr.on('data', (d) => process.stderr.write('[web] ' + String(d)));

const shutdown = async () => {
  web.kill();
  await app.close();
  await h.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
setTimeout(() => { console.log('READY'); }, 6000);
