import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ERROR_CODES, errorBody, type ReadyPayload } from '@airouter/contracts';
import {
  createPluginRegistry,
  createRuntimePluginRegistry,
  DEFAULT_PLUGIN_DIR,
  loadPluginsFromDir,
  loadRuntimePluginsFromDir,
  LoginSessionManager,
  type PluginRegistry,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import {
  backfillPluginRegistry,
  listPluginRegistry,
  loadRateLimitStrategies,
  resolveEnabledPluginIds,
  type Database,
  type EnabledResolution,
  type RetentionPolicy,
} from '@airouter/storage';
import { createInflightTracker, createRoundRobinCursor, IdempotencyCache, RateLimiter } from '@airouter/core';
import type { CircuitBreaker, InflightTracker, RouteOrdering, RoundRobinCursor } from '@airouter/core';
import type { deliver, StreamOpenOptions, StreamOpenResult } from '@airouter/upstream';
import { registerAdminRoutes } from './admin-routes';
import { registerDataPlane } from './chat-routes';
import { registerAnthropicRoutes } from './anthropic-routes';
import { registerLocalBoundary } from './local-boundary';
import { registerObservabilityRoutes } from './observability-routes';
import { registerCircuitRoutes } from './circuit-routes';
import { registerPortabilityRoutes } from './portability-routes';
import { registerCatalogRoutes } from './catalog-routes';
import { setupCircuitBreaker } from './circuit-policy';
import { registerPluginRoutes } from './plugin-routes';
import { backfillAuthTypesFor, createPluginHotLoader, type PluginHotLoader } from './plugin-hot-load';
import { createPluginAuthHost } from './plugin-auth-host';
import { healSupplierStatusOfEnabledPlugins } from './plugin-supplier-heal';
import { traceIdFor, markRequestStart } from './trace';
import { createLegacyMarker } from './legacy-paths';
import { hasBodyMethod, logPayloadTooLarge, payloadTooLargeBody } from './body-limit';

/**
 * 请求体上限默认值 **64 MiB**。
 *
 * 与 app 包 `AppConfig.bodyLimitBytes` 的默认值保持一致 —— 后者是**权威来源**
 * （服务入口会显式传入），这里只是 `buildApp` 被直接调用时（测试、脚本）的兜底。
 * 两处都写同一个数而不是让 buildApp 依赖 app 包：依赖方向不允许
 * （app → api），且 api 不该为了一个常量引入上层包。
 *
 * 但**两处必须同步改**：如果这里还是 16 MiB 而上层已改 64 MiB，
 * 测试（走 buildApp 直调）会与生产行为不一致，而这类不一致恰恰
 * 最容易被误读成"本地好好的，上线就 413"。
 *
 * 为什么不是 Fastify 默认的 1 MiB、为什么也不是 16 MiB：见
 * BuildAppOptions.bodyLimit 与 app 包里的实测数据（长会话 40.6 MiB）。
 */
const DEFAULT_BODY_LIMIT = 64 * 1024 * 1024;

export interface BuildAppOptions {
  plugins?: PluginRegistry;
  /** M0 未接数据库；M1 起由 storage 注入真实探针。 */
  readiness?: { database: () => Promise<boolean> };
  /**
   * 数据库句柄。**不传则管理面读写端点不注册**（返回 503），
   * 而不是注册一堆一点就 500 的路由。
   *
   * 用「不注册」而不是「注册后返回 503」的区别：前者在 `/ready`
   * 已报 degraded 的前提下，让路由表本身如实反映能力；
   * 后者会让人看到 40 多个端点都存在，误以为只是"暂时故障"。
   */
  database?: Database;
  /**
   * 数据面投递实现。**仅供测试注入**：生产代码绝不该替换它，
   * 否则 SSRF 校验与超时会被静默绕过。做成可选参数是为了让
   * "第 1 个候选返回 5xx"这类场景能被稳定复现 —— 靠真实上游做不到。
   */
  deliverImpl?: typeof deliver;
  /** 流式打开（含首 chunk 探测）注入点，理由同上 */
  openStreamImpl?: (o: StreamOpenOptions) => Promise<StreamOpenResult>;
  /** 选路策略，默认 priority（主备语义） */
  strategy?: RouteOrdering;
  /** 熔断器，默认每进程一个 */
  breaker?: CircuitBreaker;
  /** round_robin 游标；不传则每进程一个 */
  rrCursor?: RoundRobinCursor;
  /**
   * 在途计数（least_conn 的度量基础）；不传则每进程一个。
   *
   * 必须全进程共用：两条协议入口打的是同一批 Key，
   * 各自一份计数会让「Key 上真实压着 6 条」在每侧都只看到 3 条，
   * least_conn 于是把流量继续往已经拥塞的 Key 上压。
   */
  inflight?: InflightTracker;
  /** 每 Key 每窗口的配额；不传即不限制 */
  quota?: { windowSeconds: number; maxRequests: number };
  /**
   * 限流器（FR-13）。不传则从数据库加载策略后自动建一个。
   *
   * 允许注入是为了让测试能塞一个假时钟快进窗口，
   * 而不必真等 5 小时。
   */
  limiter?: RateLimiter;
  /**
   * 幂等缓存（FR-22）。不传则用默认配置建一个。
   *
   * 默认 TTL 5 分钟（与 PRD 验收条件一致）、上限 1000 条。
   * **只存内存不落库** —— D-14 的正文零存储是 Must 级约束，
   * 不能为了一个 Should 级功能破例（取舍详见 core/idempotency.ts）。
   */
  idempotency?: IdempotencyCache;
  /** 目录拉取的 fetch 注入点，仅供测试 */
  catalogFetchImpl?: typeof fetch;
  /** 在线插件市场的 fetch 注入点，仅供测试（D-36） */
  marketplaceFetchImpl?: typeof fetch;
  /** 插件读取凭据的 home 目录，仅供测试（默认 os.homedir()） */
  pluginHomeDir?: string;
  /** 插件清单目录，默认仓库根的 plugins/ */
  pluginDir?: string;
  /**
   * 已启用的运行时插件 id 集合（D-31）。
   *
   * **这是显式覆写，会跳过数据库求解。** 只给测试用：测试需要精确控制
   * "这一个插件加载 / 不加载"，而走求解就要先往 `plugin_registry` 写行，
   * 那会让每个测试都被迫关心授权求解的实现。
   *
   * 生产入口请用 `runtimePluginEnvIds`（`RUNTIME_PLUGINS` 兼容层的值），
   * 由本文件按 DB 覆盖 env 的语义求解 —— 直接传这个字段等于绕过授权表，
   * 于是界面上点了"停用"、重启后又活了过来（撤销是假的）。
   */
  enabledRuntimePlugins?: Set<string>;
  /**
   * `RUNTIME_PLUGINS` 兼容层的值（REQ-10）。
   *
   * 只作为**一次性导入源**：DB 无行时采纳并回填，DB 有行时以行为准。
   * 与 `enabledRuntimePlugins` 的分工是"语义 vs 覆写"，不是"新 vs 旧"。
   */
  runtimePluginEnvIds?: string[];
  /**
   * 刻意保留为可选：`pluginDir` 的默认值在 `@airouter/plugins` 里，
   * 但运行时插件的安装/卸载必须知道落盘根目录，两个默认值写两遍迟早分叉。
   */
  runtimePlugins?: RuntimePluginRegistry;
  /**
   * 数据面说 OpenAI **Responses** 的插件 id（D-58）。
   *
   * 由服务入口从 `RESPONSES_PLUGINS` 解析后注入。不传 = 不桥接任何插件，
   * 行为与改动前完全一致 —— 这样"没配这一项"绝不会改变既有通道的行为。
   */
  responsesChannels?: ReadonlySet<string>;
  /** 登录会话管理器；不传则每进程一个（进程重启后需重新登录） */
  loginSessions?: LoginSessionManager;
  /**
   * 日志保留与容量策略。由服务入口从 AppConfig 注入，让「自动清理」与
   * 管理面「立即清理」用同一套阈值；不传则用 storage 层默认值（8 天 / 5 万行）。
   */
  retention?: RetentionPolicy;
  /**
   * 日志开关。默认关闭（测试里不想要噪音），
   * 但**服务入口必须传 true** —— 否则启动信息、监听地址、
   * 密钥存储方式这些排障第一手信息全都看不到。
   * 这是实测发现的：logger:false 让 `app.log.info` 静默丢弃。
   */
  logger?: boolean;
  /**
   * 是否输出 Fastify 的**每请求**生命周期日志（incoming request / request completed）。
   *
   * 默认关闭。实测：单请求 2 行 / 377 B，30 min 压测基线 241.2 RPS 下
   * 折合 **312 MB/小时**；只要部署层把 stdout 重定向到文件（systemd、
   * docker 日志驱动、`> app.log`），约 1.6 小时就能写出 500 MB。
   * 这是与 `request_logs` 表**独立**的第二条膨胀路径，两者都要堵。
   *
   * 关掉它不损失可观测性：每条请求的状态码、耗时、错误来源、请求画像
   * 本来就会写入 `request_logs`；管理面操作另有 `operation_traces` 留痕。
   * 应用级启动信息、`app.log.error` 不受影响，仍会正常输出。
   *
   * 用 Fastify 5.12 的 `LogController` 而不是已废弃的顶层
   * `disableRequestLogging`（后者在 fastify@6 会被移除）。
   */
  logRequests?: boolean;
  /**
   * 请求体上限（字节）。**默认 64 MiB，不是 Fastify 的 1 MiB。**
   *
   * 1 MiB 是 Fastify 的默认值，而原项目（FastAPI）从不限制 —— 迁移后
   * 它变成了一个没人注意到的功能退化：一张 1 MB 截图（base64 后 1.37 MB）
   * 就被 413 拒绝，而长会话（实测 transcript 40.6 MiB，工具调用占 30 MiB）
   * **每一条都必然 413，完全收不到响应**。
   *
   * 取值与内存代价见 app 包 `AppConfig.bodyLimitBytes` 的注释与 docs/21 §22。
   */
  bodyLimit?: number;
  /**
   * 仅供测试注入：把 logger 输出导向内存，让「每请求日志确实被关闭」
   * 成为一条可执行断言，而不是只写在注释里的约定。生产不传，走 stdout。
   */
  loggerStream?: { write: (msg: string) => void };
}

/*
 * 曾有一个 `notImplemented(phase)` 助手，为未实现的端点返回 501 占位。
 * 它随「所有 M2 端点补齐」而退役 —— 留着它只会让下一个实现端点的人
 * 顺手再写一个占位，而不是去接真实逻辑。
 */

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  /**
   * FR-19：旧路径在路由匹配前重写到规范路径，弃用头在 onRequest 统一加。
   * 详见 legacy-paths.ts —— 特别是 /api/v1/admin 不得被重写的安全约束。
   */
  const legacy = createLegacyMarker();
  /**
   * 请求体上限（单一来源）。既传给 Fastify，也用于 onRequest 预检与 413 响应体 ——
   * 两处若各算一次，迟早出现"响应说 16 MiB、实际按 1 MiB 拒"的矛盾。
   */
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  const loggerOption = options.logger === true && options.loggerStream
    ? { level: 'info' as const, stream: options.loggerStream }
    : (options.logger ?? false);
  const app = Fastify({
    logger: loggerOption,
    /**
     * 上限来自配置（默认 16 MiB），**不是 Fastify 的 1 MiB**。
     * 1 MiB 会让一张 1 MB 截图（base64 后 1.37 MB）被 413 拒绝 ——
     * 见 BuildAppOptions.bodyLimit 注释。
     */
    bodyLimit,
    rewriteUrl: legacy.rewriteUrl,
    // 每请求日志是服务日志膨胀的唯一大头；默认关闭，见 BuildAppOptions.logRequests。
    // 保留 logger 本身，启动信息 / 应用级 error / janitor 告警照常输出。
    logController: new LogController({
      disableRequestLogging: options.logRequests !== true,
    }),
  });
  /** 熔断器全进程共用，并把账户级策略快照接进去（细节见 circuit-policy.ts） */
  const { breaker: sharedBreaker, refresh: refreshCircuitPolicies } =
    setupCircuitBreaker(app, options.breaker, options.database);
  await refreshCircuitPolicies();

  const sharedRrCursor = options.rrCursor ?? createRoundRobinCursor();
  /** 在途计数同理：两条协议共用，least_conn 看到的才是真实负载 */
  const sharedInflight = options.inflight ?? createInflightTracker();

  const registry = options.plugins ?? createPluginRegistry();

  /**
   * 从本机目录加载插件清单（FR-23）。
   *
   * 为什么在 buildApp 里加载而不是在服务入口：
   * 管理面 `/plugins` 端点读的是这个 registry，如果加载发生在
   * 注册路由之后，第一个 `/plugins` 请求会返回空列表 ——
   * "插件明明放着却不出现"，而重启一次又好了（取决于加载时机）。
   *
   * 加载失败不阻断启动：一个坏清单不该让网关起不来。
   * 但**必须记日志**，否则"我的插件为什么没出现"无从查起。
   */
  const pluginDir = options.pluginDir ?? DEFAULT_PLUGIN_DIR;
  const pluginLoad = await loadPluginsFromDir(registry, pluginDir);
  if (pluginLoad.loaded.length > 0) {
    app.log.info({ loaded: pluginLoad.loaded, dir: pluginDir }, '[plugins] 已加载插件清单');
  }
  if (pluginLoad.rejected.length > 0) {
    /**
     * 用 warn 而不是 error：插件清单坏了不影响核心转发（FR-23 明确要求
     * "其它供应商能力不受影响"）。但必须是 warn —— 用 info 会被日志级别过滤掉。
     */
    app.log.warn({ rejected: pluginLoad.rejected }, '[plugins] 部分插件清单被拒绝');
  }

  /**
   * 运行时（可执行）插件（D-31）。
   *
   * ── 为什么要传 enabledIds ──
   * **未启用的插件连 import 都不做**：装了不等于启用，
   * "一份可执行代码安静地躺在内存里"本身就是一个风险面。
   *
   * ── host.auth.set 做什么 ──
   * 插件续期后会调 `client.auth.set(provider, auth)` 把新凭据交回来。
   * 这里把它写进 plugin_credentials —— 若只存在内存里，
   * 进程重启后就有了一份已作废的 refresh（OAuth 的 refresh 是一次性的），
   * 表现为"重启后必须重新登录"。
   */
  const runtimeRegistry = options.runtimePlugins ?? createRuntimePluginRegistry();
  const loginSessions = options.loginSessions ?? new LoginSessionManager();
  /** D-38：热加载器与启动加载共用同一个 host，因此装配在下方 database 分支里 */
  let hotLoader: PluginHotLoader | undefined;
  if (options.database) {
    /**
     * ── 授权源求解：DB 覆盖 env，绝不并集（REQ-10 / §3.3）──
     *
     * 必须发生在这里 —— `loadRuntimePluginsFromDir` 之前、`options.database`
     * 已确定之后。放到加载之后就没有意义了（集合已经用掉），放到更前面则
     * 数据库可能还不存在。
     *
     * 为什么 `enabledRuntimePlugins` 一旦传了就**跳过求解**：它是测试用的
     * 显式覆写。若还去查库，一个只想过"加载/不加载"两态的测试就得先
     * 理解整套授权语义，测试与被测逻辑耦合到没有价值。
     */
    let resolution: EnabledResolution | null = null;
    let enabledIds: Set<string>;
    if (options.enabledRuntimePlugins) {
      enabledIds = options.enabledRuntimePlugins;
    } else {
      resolution = await resolveEnabledPluginIds(
        options.database,
        options.runtimePluginEnvIds ?? [],
      );
      enabledIds = resolution.enabled;
    }

    /**
     * `shadowed` 必须 warn，不能静默忽略。
     *
     * 这组 id 的特征是"env 里还写着、但界面已经停用了"。静默忽略的后果是
     * 使用者看着 `RUNTIME_PLUGINS=autoclaw` 却怎么也不加载，只能去怀疑
     * 路径、权限、哈希 —— 而真实原因是库里那行 `enabled=false`，一句话就能说清。
     */
    if (resolution && resolution.shadowed.length > 0) {
      app.log.warn(
        { shadowed: resolution.shadowed },
        '[plugins] RUNTIME_PLUGINS 里仍列着这些插件，但数据库已把它们停用 —— 以数据库为准（建议从环境变量里删掉）',
      );
    }

    /**
     * 宿主回调只构造一次：启动加载与 D-38 热加载必须用**同一个** host。
     * 构造过程见 plugin-auth-host.ts（含 D-37 的槽位上下文）。
     */
    const pluginAuthHost = createPluginAuthHost({
      db: options.database,
      runtimeRegistry,
      log: app.log,
    });

    const rtLoad = await loadRuntimePluginsFromDir(
      runtimeRegistry,
      pluginDir,
      enabledIds,
      pluginAuthHost,
    );

    hotLoader = createPluginHotLoader({
      db: options.database,
      runtimeRegistry,
      pluginDir,
      host: pluginAuthHost,
      log: app.log,
    });
    /* D-58 / D-66：启动期数据自愈（authType 补写、供应商误停用回滚）。
       必须在启动后立刻做 —— 额度接口只读注册表、不触发热加载。 */
    await backfillAuthTypesFor(options.database, rtLoad.loaded, app.log);
    await healSupplierStatusOfEnabledPlugins(options.database, rtLoad.loaded, app.log);
    if (rtLoad.loaded.length > 0) {
      app.log.info({ loaded: rtLoad.loaded }, '[plugins] 运行时插件已加载');
    }
    /**
     * 未加载的用 warn 而不是 info：使用者需要知道"我启用了但没生效"，
     * 而 info 会被日志级别过滤掉。
     */
    if (rtLoad.notLoaded.length > 0) {
      app.log.warn({ notLoaded: rtLoad.notLoaded }, '[plugins] 运行时插件未加载');
    }
    if (rtLoad.rejected.length > 0) {
      app.log.warn({ rejected: rtLoad.rejected }, '[plugins] 运行时插件清单被拒绝');
    }

    /**
     * ── 回填必须在加载**之后**（REQ-10）──
     *
     * 只有加载完才知道磁盘上那份清单真实的 `version` 与 `permissions`。
     * 在加载前回填只能猜，而猜出来的 permissions 会进
     * `plugin_registry.permissions`，成为界面展示与指纹校验的一部分 ——
     * 那是一条"库里写的和磁盘不一样"且永不报错的缺陷。
     *
     * 只回填**确实加载出 entry** 的 id：env 列了但磁盘没目录的，写库等于
     * 给一行指向不存在目录的记录，下次启动会加载失败且原因指向"文件不见了"。
     */
    if (resolution && resolution.backfill.length > 0) {
      const loadedIds = new Set(rtLoad.loaded);
      const rows = resolution.backfill
        .filter((id) => loadedIds.has(id))
        .map((id) => {
          const entry = runtimeRegistry.get(id);
          const manifest = entry?.manifest;
          if (!manifest) return null;
          return {
            id,
            version: manifest.version,
            permissions: {
              readablePaths: [...manifest.permissions.readablePaths],
              allowedOutboundHosts: [...manifest.permissions.allowedOutboundHosts],
              mayDecryptSecrets: manifest.permissions.mayDecryptSecrets,
              mayReadSystemCredentials: manifest.permissions.mayReadSystemCredentials,
            },
            fingerprint: (manifest.runtime?.sha256 ?? '').slice(0, 16),
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);

      const missing = resolution.backfill.filter((id) => !loadedIds.has(id));
      if (missing.length > 0) {
        /**
         * 不写库、只 warn：这些 id 在 env 里但磁盘上没有（或加载失败）。
         * 写库会让下次启动"库里说有、磁盘上没有"，而那条错误只会说
         * "manifest 读不到"，不指向"你环境变量写错了名字"。
         */
        app.log.warn(
          { ids: missing },
          '[plugins] RUNTIME_PLUGINS 里这些 id 没有对应磁盘目录或加载失败，不回填数据库',
        );
      }
      if (rows.length > 0) {
        await backfillPluginRegistry(options.database, rows);
        app.log.info(
          { backfilled: rows.map((r) => r.id) },
          '[plugins] 已把 RUNTIME_PLUGINS 的插件回填进 plugin_registry（此后以数据库为准）',
        );
      }
    }

    /**
     * ── 指纹校验（REQ-21）──
     *
     * `plugin_registry.fingerprint` 存的是**入口文件 sha256 前 16 位**
     * （§8-1 拍板），与运行时 `manifest.runtime.sha256` 同源，因此可以直接
     * 前缀比对。这里只 warn：清单被外部改过不代表一定要拒绝启动 ——
     * 拒绝会让"改错一个字"变成"网关起不来"，而加载器自己的闸门②
     * （哈希比对）已经拒绝加载了那份代码。管理面把它显示成
     * `manifestModified` 让人去看，是更合适的处理。
     */
    const registryRows = await listPluginRegistry(options.database);
    const fpById = new Map(registryRows.map((r) => [r.pluginId, r.fingerprint]));
    const modified: Array<{ id: string; pinned: string; onDisk: string }> = [];
    for (const entry of runtimeRegistry.all()) {
      const pinned = fpById.get(entry.id);
      const onDisk = (entry.manifest.runtime?.sha256 ?? '').slice(0, 16);
      if (!pinned || !onDisk) continue;
      if (onDisk.startsWith(pinned)) continue;
      modified.push({ id: entry.id, pinned, onDisk });
    }
    if (modified.length > 0) {
      app.log.warn(
        { modified },
        '[plugins] 清单指纹与数据库记录不一致 —— 磁盘上的插件被外部修改过',
      );
    }
  }

  /**
   * 允许 `application/json` + 空 body。
   *
   * 这不是放宽校验，而是修两个会让正常调用失败、且报错指向错地方的缺陷：
   *
   * 1. `DELETE /api/v1/admin/keys/{id}` 本就不需要 body，但调用方常会
   *    顺手带上 `Content-Type: application/json` → Fastify 默认抛 400
   *    `Body cannot be empty ...`，于是必须传个 `{}` 才能删。
   * 2. `POST /suppliers/{id}/disable` 这类「动作型」端点同理：动作本身
   *    没有参数，body 为空是正常形态。
   *
   * 为什么这不降低安全性：`X-Airouter-Local` 与 `application/json` 两个
   * 要求一个没减（见 local-boundary.ts），跨站请求照样被 403。
   * 空 body 与 null 都归一为 undefined，由各 handler 的 zod 校验兜底 ——
   * 该报「name required」的地方仍会报，只是不再报在传输层。
   */
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_req, body: string, done) => {
      if (body === '' || body === undefined) return done(null, undefined);
      try {
        done(null, JSON.parse(body));
        return undefined;
      } catch {
        const err = new Error('invalid JSON body') as Error & { statusCode: number };
        err.statusCode = 400;
        done(err, undefined);
        return undefined;
      }
    },
  );

  // NFR-09：trace_id 同时进响应头，便于不解析 body 也对上日志。
  // FR-19：命中旧路径时补弃用头，规范路径不补（口径见 PRD FR-19）。
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Trace-Id', traceIdFor(req));
    /**
     * 记下到达时刻。错误处理器补写日志时要用它当 `started_at` ——
     * 若在出错时才取 now()，413/400 这类请求的 `latency_ms` 会恒为 0，
     * 把"极快失败"伪装成"瞬间完成"，耗时指标直接失真（见 trace.ts）。
     */
    markRequestStart(req);

    /**
     * ── 超限预检：在**读 body 之前**就拒绝 ──
     *
     * 「不是已经有 bodyLimit 了吗？」有，但它拒绝的时机有问题：
     * Fastify 在 content-type-parser 里发现超限后立刻 `done(err)`，
     * **不排空剩余请求体**，随后 Node 带着未读数据关 socket ——
     * 上游（浏览器 / vite 代理 / 任何反向代理）看到的是
     * `ECONNRESET` / `ECONNABORTED`，最终报成一个**没有原因的 500**。
     *
     * 这不是理论推演，是本机实测：同一个 17 MiB 请求
     *   直连 39000  → 413（我们的 JSON 错误体，正确）
     *   经 vite 代理 → 500（代理的 `write ECONNABORTED`）
     * 于是"发太大了"在经代理使用时退化成一个查不到原因的失败。
     *
     * 修法：有 `content-length` 且超限时，直接回 413 并
     * `req.raw.resume()` 把剩下的字节读完再关。宁可多读一遍丢弃，
     * 也不要让调用方拿到一个语义错误的 500。
     *
     * 只处理带 content-length 且方法带 body 的请求：
     *  - chunked（无 content-length）走原来的 bodyLimit 路径，
     *    因为提前判断不了大小 —— 那里仍可能是 500，但这不是常见形态
     *  - GET/HEAD 没有 body，判断无意义
     */
    if (!reply.sent && hasBodyMethod(req.method)) {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > bodyLimit) {
        reply.code(413).send(payloadTooLargeBody(req, bodyLimit, declared));
        logPayloadTooLarge(options.database, req);
        req.raw.resume();
        return reply;
      }
    }

    if (legacy.marker.get(req.raw)) {
      reply.header('Deprecation', 'true');
      reply.header('Sunset', 'AIRouter v2.0');
    }
  });

  registerLocalBoundary(app);

  app.setErrorHandler((err, req, reply) => {
    const e = err as { statusCode?: number; message?: string; code?: string };
    const candidate = e.statusCode ?? 500;
    const status = candidate >= 400 && candidate < 600 ? candidate : 500;

    /**
     * ── 413：必须单独处理，否则它是一条**完全隐形**的失败 ──
     *
     * 问题不是"上限太小"（那已由 bodyLimit 配置解决），而是这类请求
     * 在**任何地方都看不到**：它在 onRequest 之后、handler 之前就被
     * Fastify 拒掉，数据面的 safeLog 根本没机会执行 ——
     * 于是后台日志页干净得像什么都没发生，用户只看到客户端报 413，
     * 无从判断"是我发太大了，还是网关出故障"。
     *
     * 这里补一条 `request_logs`，并用**专用错误码** `payload_too_large`。
     * 不复用 `invalid_request`：用户看到 "invalid_request" 会去检查
     * JSON 语法与必填字段，而真实原因是体积 —— 完全指错方向。
     *
     * details 里只放尺寸与上限（整数），不放任何正文片段（D-14）。
     */
    if (status === 413) {
      const limit = bodyLimit;
      const declared = Number(req.headers['content-length']);
      reply.code(413).send(payloadTooLargeBody(req, limit, declared));
      /**
       * 补写日志（fire-and-forget）。走统一函数，理由见 body-limit.ts：
       * 413 若不留痕，后台日志页会干净得像什么都没发生。
       */
      logPayloadTooLarge(options.database, req);
      return;
    }

    // 4xx 是调用方错误，回显 message 有助排障；5xx 可能夹带 SQL / 路径 / 上游主机，
    // 一律替换为固定文案，细节只进服务端日志（NFR-02 / 02 §5.2 details 禁含敏感信息）。
    const message = status >= 500 ? 'internal error' : (e.message ?? 'invalid request');
    reply.code(status).send(errorBody(
      status >= 500 ? ERROR_CODES.INTERNAL_ERROR : ERROR_CODES.INVALID_REQUEST,
      message,
      traceIdFor(req),
    ));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorBody(
      ERROR_CODES.NOT_FOUND,
      `route ${req.method} ${req.url.split('?')[0] ?? req.url} not found`,
      traceIdFor(req),
    ));
  });

  app.get('/health', () => ({ status: 'ok' as const }));

  // NFR-09：/health 与 /ready 语义分离。/ready 必须反映依赖真实可用性，
  // 依赖不可用时返回 503 degraded，不得在 DB 未连接时仍报 ready。
  //
  // M1 起 PostgreSQL 是本应用的必需品（密钥、路由、日志全在库里），
  // 因此 `not_configured` 不再是"合法的无库模式"，而是**配置缺失**——
  // 同样按 degraded 处理。否则调度方会把流量打给一个根本服务不了的服务，
  // 这正是 RV-17 要消除的那类谎报。
  app.get('/ready', async (_req, reply): Promise<ReadyPayload | void> => {
    let database: ReadyPayload['checks']['database'] = 'not_configured';
    if (options.readiness) {
      /**
       * 探针**自己抛异常**时必须归为 unavailable，不能漏成 500。
       *
       * 这里踩过一次：把 `h.db.ping()` 写成不存在的成员，`/ready` 直接 500。
       * 后果不只是"状态错"—— 500 与 503 在调度方的语义完全不同：
       * 503 degraded 是"别给我流量，我依赖挂了"；500 是"我这个服务有 bug"。
       * 探针本身出错恰恰属于前者（连不上库），报 500 会把排查方向
       * 从"数据库连接"引到"应用代码",方向错得非常贵。
       */
      try {
        database = (await options.readiness.database()) ? 'ok' : 'unavailable';
      } catch {
        database = 'unavailable';
      }
    }
    const ready = database === 'ok';
    const payload: ReadyPayload = {
      status: ready ? 'ready' : 'degraded',
      checks: { database, plugins: 'registry_loaded' },
    };
    if (!ready) return reply.code(503).send(payload);
    return payload;
  });

  // 数据面：无匿名放行（FR-02）；v2.2 的 /v1/models 会合并已启用插件上报的模型，
  // 当前插件默认全停，故返回空目录。
  const listModels = (req: FastifyRequest, reply: FastifyReply) => {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
      return reply.code(401).send(errorBody(
        ERROR_CODES.CLIENT_KEY_MISSING,
        'client key required',
        traceIdFor(req),
      ));
    }
    return reply.send({ object: 'list', data: [] });
  };
  app.get('/v1/models', listModels);

  /**
   * 数据面 · 转发（M1）：有库才注册，理由同管理面 ——
   * 无库时连客户端 Key 都没法校验，注册了也只能返回 503。
   */
  if (options.database) {
    /**
     * 限流策略从 provider_types 表加载（FR-13 的"表驱动"）。
     *
     * 为什么在 buildApp 里同步加载而不是惰性：策略是启动必需配置，
     * 惰性加载会让"第一个请求"承担一次额外查询，且策略错了要等
     * 第一个请求才暴露。启动时就加载，问题停在启动阶段。
     *
     * 加载失败不阻断启动（返回空策略 = 不限流）：
     * 一条坏配置让整个网关起不来，比"暂时没限流"糟糕得多。
     */
    const limiter = options.limiter ?? new RateLimiter();
    if (!options.limiter) {
      try {
        const { loaded, skipped } = await loadRateLimitStrategies(options.database);
        limiter.load(loaded.map((l) => l.config));
        if (skipped.length > 0) {
          app.log.warn({ skipped }, '[rate-limit] 部分策略配置非法，已跳过');
        }
        if (loaded.length > 0) {
          app.log.info({ count: loaded.length }, '[rate-limit] 策略已加载');
        }
      } catch (err) {
        app.log.warn({ error: (err as Error).message }, '[rate-limit] 策略加载失败，本次启动不限流');
      }
    }
    /**
     * 暴露热重建入口：改完 provider_types 后调 `app.reloadRateLimit()` 即生效，
     * 不重启。计数桶刻意不清空（见 rate-limit.ts 头注释）。
     */
    app.decorate('reloadRateLimit', async () => {
      const { loaded } = await loadRateLimitStrategies(options.database!);
      limiter.load(loaded.map((l) => l.config));
      return loaded.length;
    });

    /**
     * 幂等缓存。**只在内存里**，进程退出即失效。
     *
     * 为什么不做成可持久化：D-14 硬禁止响应正文落库。
     * 幂等重放需要正文，所以只能在内存 ------ 这是约束下的唯一解，
     * 不是"暂未实现"。重启后同一空键会真的重新转发一次，
     * 这个窗口（TTL 内）比"所有响应体永久躺在库里"的代价小得多。
     */
    const idemCache = options.idempotency ?? new IdempotencyCache({
      ttlSeconds: 300,
      maxEntries: 1000,
    });

    registerDataPlane(app, {
      database: options.database,
      ...(options.deliverImpl ? { deliverImpl: options.deliverImpl } : {}),
      ...(options.openStreamImpl ? { openStreamImpl: options.openStreamImpl } : {}),
      ...(options.strategy ? { strategy: options.strategy } : {}),
      breaker: sharedBreaker,
      rrCursor: sharedRrCursor,
      inflight: sharedInflight,
      runtimePlugins: runtimeRegistry,
      ...(options.responsesChannels ? { responsesChannels: options.responsesChannels } : {}),
      ...(options.quota ? { quota: options.quota } : {}),
      limiter,
      idempotency: idemCache,
    });

    /**
     * Anthropic 协议入口（FR-08）。
     *
     * 与 OpenAI 入口**共用同一个 breaker 实例**：熔断状态是按
     * `(key_pk, model)` 计的，同一个上游 Key 从两条协议入口打过去
     * 是同一个故障域。各自一个实例会让"OpenAI 侧已熔断、
     * Anthropic 侧还在打"，等于熔断白做。
     */
    registerAnthropicRoutes(app, {
      database: options.database,
      ...(options.deliverImpl ? { deliverImpl: options.deliverImpl } : {}),
      ...(options.openStreamImpl ? { openStreamImpl: options.openStreamImpl } : {}),
      ...(options.strategy ? { strategy: options.strategy } : {}),
      breaker: sharedBreaker,
      rrCursor: sharedRrCursor,
      inflight: sharedInflight,
      runtimePlugins: runtimeRegistry,
      ...(options.responsesChannels ? { responsesChannels: options.responsesChannels } : {}),
      ...(options.quota ? { quota: options.quota } : {}),
      limiter,
      idempotency: idemCache,
    });
  } else {
    app.post('/v1/messages', (_req, reply) =>
      reply.code(503).send(errorBody(
        ERROR_CODES.STORAGE_UNAVAILABLE,
        'database not configured; anthropic plane unavailable',
        traceIdFor(_req),
      ))
    );
    app.post('/v1/chat/completions', (_req, reply) =>
      reply.code(503).send(errorBody(
        ERROR_CODES.STORAGE_UNAVAILABLE,
        'database not configured; data plane unavailable',
        traceIdFor(_req),
      ))
    );
    /**
     * 无库时仍提供插件**只读列表**。
     *
     * 它读的是内存 registry，不需要数据库 ——
     * 而"我装了哪些插件、它们要读什么"恰恰是无库时唯一还能回答的问题。
     * 启停用需要写库（要建账户），所以那些端点在这条分支里确实不可用。
     */
    app.get('/api/v1/admin/plugins', () => ({ data: registry.summaries() }));
  }

  /**
   * 管理面 · 配置域（M1）：供应商 / Key / 别名 / 绑定 / 客户端 Key / 供应商类型。
   *
   * 无库时不注册，改由统一的 503 兜底回答，原因见 BuildAppOptions.database 的注释。
   */
  if (options.database) {
    registerAdminRoutes(app, options.database, { onCircuitPolicyChanged: refreshCircuitPolicies });
    registerObservabilityRoutes(app, options.database, options.retention);
    /** 熔断状态可观测性：策略变严后，必须能看出"哪些 Key 被冻、还要等多久" */
    registerCircuitRoutes(app, sharedBreaker, {
      inflight: sharedInflight, strategy: options.strategy ?? 'priority', database: options.database,
    });
    registerPortabilityRoutes(app, options.database);
    registerCatalogRoutes(app, {
      database: options.database,
      ...(options.catalogFetchImpl ? { fetchImpl: options.catalogFetchImpl } : {}),
      /** D-45：插件账户的目录要读插件自己的模型表，不是 `/v1/models` */
      runtimeRegistry,
    });
    registerPluginRoutes(app, {
      database: options.database,
      registry,
      runtimeRegistry,
      loginSessions,
      pluginDir,
      ...(hotLoader ? { hotLoader } : {}),
      ...(options.pluginHomeDir ? { homeDir: options.pluginHomeDir } : {}),
      ...(options.marketplaceFetchImpl
        ? { marketplaceFetchImpl: options.marketplaceFetchImpl }
        : {}),
    });
  } else {
    // 兜底放在最后注册：有库时真实路由优先，无库时明确说"没配库"而不是 404
    app.all('/api/v1/admin/*', (_req, reply) =>
      reply.code(503).send(errorBody(
        ERROR_CODES.STORAGE_UNAVAILABLE,
        'database not configured; admin API unavailable',
        traceIdFor(_req),
      ))
    );
  }

  return app;
}
