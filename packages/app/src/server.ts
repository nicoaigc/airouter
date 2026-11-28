import { buildApp } from '@airouter/api';
import { cleanupExpired, createPgDatabase, type DatabaseHandle } from '@airouter/storage';
import { loadConfig } from './config';
import { createLagMonitor } from './lag';
import { createRetentionJanitor } from './retention-janitor';

const config = loadConfig();
const lag = createLagMonitor();

/**
 * 容量策略单一来源：同时注入 buildApp（管理面「立即清理」）与 janitor（自动清理）。
 * 两边共用，才不会出现「自动按 5 万行封顶、手动却按 8 天清理」的分叉。
 */
const retentionPolicy = {
  retentionDays: config.retentionDays,
  maxLogRows: config.maxLogRows,
};

/**
 * M1：数据库从「可选」变为「按配置启用」。
 *
 * 为什么 DATABASE_URL 缺失时不直接崩：
 * 无库状态下仍有可用的部分（health、插件摘要、边界拒绝），
 * 一上来崩反而让人误判成「服务坏了」。正确做法是服务起来，
 * 但 ready 探针明确报 degraded —— 把「依赖没配好」如实说出来，
 * 而不是像 RV-17 那样谎报 ready。
 */
let database: DatabaseHandle | undefined;
if (config.databaseUrl) {
  database = createPgDatabase({ connectionString: config.databaseUrl });
}

const app = await buildApp({
  // 服务入口必须开日志：启动信息 / 监听地址 / 密钥存储方式是排障第一手信息
  logger: true,
  readiness: database ? { database: () => database!.ping() } : undefined,
  // 有库才注册管理面：无库时让路由表如实反映能力，而不是留一堆点了就 500 的端点
  database: database?.db,
  retention: retentionPolicy,
  /**
   * 选路策略（FR-10）。**必须在这里显式注入** ——
   * 不注入时 buildApp 用默认 `priority`，而 `.env` 里写的 `ROUTE_STRATEGY`
   * 就成了纯装饰：配置生效与否只能靠行为观察，最容易出现
   * "以为自己配了 least_conn，其实一直在走 priority"。
   */
  strategy: config.routeStrategy,
  /**
   * 运行时插件（REQ-10）：**授权源已迁到数据库**。
   *
   * 这里传 `RUNTIME_PLUGINS` 的值（而不是直接传 Set）是为了让 buildApp 走
   * "DB 覆盖 env" 的求解：直接传 Set 等于显式覆写，会让界面上刚点过的"停用"
   * 在下次重启时被环境变量里的旧配置顶回来 —— 撤销变成假的。
   */
  runtimePluginEnvIds: config.enabledRuntimePlugins,
  /**
   * Responses 通道（D-58）：显式点名要桥接的插件。
   * 传 Set 而非数组，因为下游只做 `has()` 判断，不需要顺序与重复。
   */
  ...(config.responsesChannels.length > 0
    ? { responsesChannels: new Set(config.responsesChannels) }
    : {}),
  /**
   * 请求体上限。**必须显式传**：不传就用 buildApp 的兜底 16 MiB，
   * 而 `.env` 里的 `BODY_LIMIT_BYTES` 会变成纯装饰 ——
   * 与 `ROUTE_STRATEGY` 同理，"配了却没生效"是最难发现的一类失效。
   */
  bodyLimit: config.bodyLimitBytes,
});

// 唯一监听地址：仅本机（NFR-16 / ADR-014）。CI 由 check:boundary 静态断言守护。
await app.listen({ port: config.port, host: config.host });
app.log.info(
  {
    port: config.port,
    host: config.host,
    // D-17：明文存储是明确决策，日志里写清楚，避免"以为加密了"
    secretStorage: config.secretStorage,
    database: database ? database.describe() : 'not_configured',
    // 服务日志与请求日志是两条独立的膨胀路径，这里如实声明前者的处理：
    // Fastify 每请求生命周期日志已关闭（实测 377 B/请求，241 RPS 下 312 MB/h）；
    // 请求级明细仍写入 request_logs，由下面的容量策略约束。
    requestLogging: 'disabled',
    retentionIntervalMin: config.retentionCleanupIntervalMin,
    /** 策略写进启动日志：排障时第一句话就能确认"到底用的是哪个" */
    routeStrategy: config.routeStrategy,
    /** 体上限也写：413 报障时能立刻确认"是不是上限被改小了" */
    bodyLimitMiB: Math.floor(config.bodyLimitBytes / 1024 / 1024),
  },
  'airouter started'
);

/**
 * FR-18 / 需求方 2026-11-07 容量裁决：时间 + 行数双阈值清理必须自动跑。
 * 只提供手动端点等于把「记得点一下」交给使用者，数据会一直涨到磁盘满。
 * 无库时不启动（没有可清的表），调度器内部 unref + 异常隔离，不影响关停与转发；
 * storage 层另有分批、单批上限、墙钟上限与批间让出，避免清理本身造成卡顿。
 * 单轮被预算截断时，调度器会用短间隔连续追赶（有轮数/墙钟上限），
 * 保证等效清理速率始终高于写入速率 —— 否则行数上限只是纸面数字。
 */
let retentionJanitor: ReturnType<typeof createRetentionJanitor> | undefined;
if (database) {
  const janitorDb = database.db;
  retentionJanitor = createRetentionJanitor({
    cleanup: () => cleanupExpired(janitorDb, retentionPolicy),
    logger: app.log,
    intervalMs: config.retentionCleanupIntervalMin * 60_000,
  });
  app.log.info(
    {
      retentionDays: config.retentionDays,
      maxLogRows: config.maxLogRows,
      intervalMin: config.retentionCleanupIntervalMin,
    },
    'retention janitor scheduled (time + row cap)'
  );
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void (async () => {
      retentionJanitor?.stop();
      lag.stop();
      await app.close();
      await database?.close();
      process.exit(0);
    })();
  });
}
