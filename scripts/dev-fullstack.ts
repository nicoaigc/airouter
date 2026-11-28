/**
 * 本地全栈启动：后端（PGlite）+ 前端 dev server。
 *
 * 三种模式，按「数据要不要留」选：
 *
 *   pnpm dev:full             空库 + 内存 PGlite，进程退出数据即消失
 *   pnpm dev:demo             带演示数据的内存库，供 check:web 与手工看界面
 *   pnpm dev:local            落盘 PGlite（data/pglite），重启数据不丢，适合长期本机使用
 *
 * `--data-dir=/abs/path` 可覆盖落盘目录；`AIROUTER_DATA_DIR` 等效。
 * `--seed` 只在库里尚无供应商时写入演示数据（持久化库第二次启动会跳过）。
 *
 * 为什么默认仍是内存库：check:web 断言「初始 3 行」，需要每次都是干净状态；
 * 而且「一个看起来有内容的空系统」会让人分不清数字是真实数据还是脚本编的。
 *
 * 生产路径不在这里：`pnpm db:migrate` + `pnpm dev`（真 PG）。
 * PGlite 是 WASM 单连接实现，可验证 SQL 正确性，但**不能验证并发原子性**，
 * 也不具备真 PG 的 autovacuum 行为，不要拿它做性能/并发验收基线。
 *
 * 容量策略与 server.ts 同源（loadConfig + 同一个 retentionPolicy）：
 * 两个入口曾经各自装配，导致开发模式下自动清理根本没启动 —— 见 README / docs/21 §11。
 */
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { buildApp } from '@airouter/api';
import { loadConfig, createRetentionJanitor } from '@airouter/app';
import {
  applyMigrations,
  cleanupExpired,
  countPublicTables,
  createPgliteDatabase,
  loadMigrationSql,
  recoverIfCorrupted,
  startSnapshotScheduler,
} from '@airouter/storage';

// 注意：本文件在 scripts/ 下，迁移目录在仓库根的 packages/ 下。
// 写成 './packages/...' 会解析成 scripts/packages/... —— 启动即 ENOENT。
const DIR = fileURLToPath(new URL('../packages/storage/drizzle/', import.meta.url));
const WEB_DIR = fileURLToPath(new URL('../apps/web', import.meta.url));

const argv = process.argv.slice(2);
const withSeed = argv.includes('--seed');
const withPersist = argv.includes('--persist');
const dirArg = argv.find((a) => a.startsWith('--data-dir='))?.slice('--data-dir='.length);

/** 只有落盘模式才需要目录；内存库传 'memory://' 即可。 */
const dataDir = withPersist
  ? resolve(dirArg ?? process.env.AIROUTER_DATA_DIR ?? 'data/pglite')
  : undefined;
if (dataDir) mkdirSync(dataDir, { recursive: true });

/**
 * 落盘库启动前先探测。异常关机留下的半截 WAL 会让 PG 启动时 PANIC，
 * PGlite 只抛一句 `Aborted()`，Drizzle 再包成看不出所以然的
 * `CREATE TABLE ... Failed query`。自愈把坏库改名隔离，优先用快照恢复，
 * 没有快照就新建空库 —— 服务先起来，数据留着人工抢救。
 *
 * 内存库（dev:full / dev:demo）没有持久化目录，不需要这一步。
 */
if (dataDir) {
  const recovery = await recoverIfCorrupted({
    dataDir,
    create: (dir, load) => new PGlite(dir, load ? { loadDataDir: load } : {}),
    logger: {
      warn: (msg) => console.warn(msg),
      info: (msg) => console.log(msg),
    },
  });
  if (recovery.outcome.kind !== 'opened') {
    console.warn(`[db] 自愈完成：${recovery.outcome.message}`);
  }
}

const h = createPgliteDatabase(dataDir ? { dataDir } : {});

/**
 * 快照调度只在落盘模式启动。异常关机最多丢一个间隔（默认 5 分钟）的写入。
 * 首次延迟给迁移留出时间，避免把「还没建表的空库」当成基线快照。
 */
const snapshotScheduler = dataDir && h.snapshot
  ? startSnapshotScheduler({
      dump: h.snapshot,
      snapshotDir: `${dataDir}-snapshots`,
      initialDelayMs: 30_000,
      logger: {
        info: (msg) => console.log(msg),
        warn: (msg) => console.warn(msg),
      },
    })
  : undefined;

const { files } = loadMigrationSql(DIR);

/**
 * ── 迁移必须逐文件记账，不能"有表就全跳"（D-54）──
 *
 * 原先是 `countPublicTables() === 0 ? 跑全部 : 全跳`。问题是：
 * **库建好之后新增的迁移永远不跑**。加列、加表都不生效，而启动日志
 * 还理直气壮地说"已有 14 张表，跳过迁移"。
 *
 * 加 `request_logs` 四列时就撞上了：迁移生成了、代码改了，启动后
 * 一读日志直接 500（列不存在），却没有任何地方提示迁移没跑。
 *
 * 那些 SQL 又都不幂等（`CREATE TABLE` 无 `IF NOT EXISTS`、
 * 还有 `DROP INDEX`），所以也不能简单改成"每次全跑"。
 * 正确做法是按文件名记账，只跑没跑过的 —— 见 `applyMigrations`。
 */
const mig = await applyMigrations(
  h.db,
  files,
  (name) => readFileSync(join(DIR, name), 'utf8'),
);
if (mig.applied.length > 0) {
  console.log(`[db] 应用了 ${mig.applied.length} 个迁移：${mig.applied.join(', ')}`);
} else {
  console.log(`[db] 迁移已是最新（跳过 ${mig.skipped.length} 个）`);
}
console.log(`[db] 表数：${await countPublicTables(h.db)}`);

console.log(`[db] 模式：${dataDir ? `落盘 ${dataDir}` : '内存（退出即丢）'}`);

if (withSeed) {
  /** 动态 import：不带 --seed 时这段代码根本不该被加载。 */
  const { seedDemo, hasSeedData } = await import('./seed-demo');
  if (await hasSeedData(h.db)) {
    console.log('SEEDED=0');
    console.log('  库里已有供应商数据，跳过演示数据（避免重复插入 / 污染已有配置）');
  } else {
    const r = await seedDemo(h.db);
    console.log('SEEDED=1');
    console.log('CLIENT_KEY=' + r.clientKeySecret);
    console.log(`  演示供应商 ${r.accounts.length} 个，全部为虚构数据（密钥形如 sk-*-demo-*）`);
  }
} else {
  console.log('SEEDED=0');
  console.log('  空库启动。需要演示数据请加 --seed（或 pnpm dev:demo）');
}

/**
 * 容量策略单一来源：和 packages/app/src/server.ts 一样从 loadConfig() 取值，
 * 同时注入 buildApp（管理面「立即清理」）与 janitor（自动清理）。
 * 之前这个脚本两边都没接，导致本地全栈模式下 5 万行上限只是个纸面数字。
 */
const config = loadConfig();
const retentionPolicy = {
  retentionDays: config.retentionDays,
  maxLogRows: config.maxLogRows,
};

/**
 * 后端端口。
 *
 * 默认仍是 39000，只有显式设 `PORT` 才改 —— 这样"另起一个验证实例"
 * 不需要改动任何代码，也不会误把主实例的端口顶掉。
 * 前端端口随之 +1，避免两个 vite 抢同一个端口。
 */
const BACKEND_PORT = Number(process.env.PORT ?? 39000);
const WEB_PORT = BACKEND_PORT + 1;

const app = await buildApp({
  logger: false,
  database: h.db,
  readiness: { database: () => h.ping() },
  retention: retentionPolicy,
  /* 与 server.ts 同源：本地跑也要能验证 ROUTE_STRATEGY 是否真的生效 */
  strategy: config.routeStrategy,
  /*
   * 运行时插件（REQ-10）：授权源以数据库为准，RUNTIME_PLUGINS 降级为兼容层。
   * 传数组而不是 Set，让 buildApp 走"DB 覆盖 env"的求解 ——
   * 传 Set 是"显式覆写"，会让界面上刚点过的停用在重启后被 env 顶回来。
   */
  runtimePluginEnvIds: config.enabledRuntimePlugins,
  /* 体上限同源：否则本地 413 而生产正常（或反之），排查方向会被带偏 */
  bodyLimit: config.bodyLimitBytes,
});
await app.listen({ port: BACKEND_PORT, host: '127.0.0.1' });
console.log(`backend listening on 127.0.0.1:${BACKEND_PORT}`);

/**
 * 自动清理必须在这条路径上也跑起来。
 * logger 刻意静默常规轮次（每 1 分钟一条 info 会变成新的日志噪音），
 * 只在真的删到数据、告警或失败时输出 —— 与「服务日志别太大」同一口径。
 */
let cleanedLogs = 0;
const janitor = createRetentionJanitor({
  cleanup: async () => {
    const r = await cleanupExpired(h.db, retentionPolicy);
    if (r.logsDeleted > 0 || r.statsDeleted > 0) {
      cleanedLogs += r.logsDeleted;
      console.log(
        `[retention] 清理 ${r.logsDeleted} 条日志 / ${r.statsDeleted} 行聚合` +
        `（累计 ${cleanedLogs} 条，触发=${r.triggeredBy}）`
      );
    }
    return r;
  },
  logger: {
    info: () => {},
    warn: (obj, msg) => console.warn('[retention]', msg, JSON.stringify(obj)),
    error: (obj, msg) => console.error('[retention]', msg, JSON.stringify(obj)),
  },
  intervalMs: config.retentionCleanupIntervalMin * 60_000,
  // 开发脚本缩短首次延迟，便于启动后立刻确认调度器真的在跑。
  initialDelayMs: 3_000,
});
console.log(
  `[retention] 自动清理已启动：${config.retentionDays} 天 / ${config.maxLogRows} 行上限 / ` +
  `每 ${config.retentionCleanupIntervalMin} 分钟（截断后有界追赶）`
);
console.log(`[route] 选路策略：${config.routeStrategy}`);
/**
 * 运行时插件状态必须打出来。
 *
 * 不打的话，"我配了 RUNTIME_PLUGINS 但插件没生效"只能靠翻管理面
 * `/plugins/:id/auth` 才发现，而那时人已经在怀疑别的东西了。
 */
console.log(
  config.enabledRuntimePlugins.length > 0
    ? `[plugins] 运行时插件：${config.enabledRuntimePlugins.join(', ')}（已授权执行代码）`
    : '[plugins] 运行时插件：未启用（不执行任何第三方代码）'
);
console.log(`[body] 请求体上限：${Math.floor(config.bodyLimitBytes / 1024 / 1024)} MiB`);

// 启动前端 dev server
const web = spawn('npx', ['vite', '--port', String(WEB_PORT)], {
  cwd: WEB_DIR,
  stdio: 'pipe',
  shell: true,
});
web.stdout.on('data', (d) => process.stdout.write('[web] ' + String(d)));
web.stderr.on('data', (d) => process.stderr.write('[web] ' + String(d)));

const shutdown = async () => {
  janitor.stop();
  // 优雅退出前留一份最新快照，把异常关机时的数据损失压到最小。
  snapshotScheduler?.stop();
  await snapshotScheduler?.runNow();
  web.kill();
  await app.close();
  await h.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
setTimeout(() => { console.log('READY'); }, 6000);
