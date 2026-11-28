import {
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  DEFAULT_MAX_LOG_ROWS,
  MIN_ROW_LIMIT,
  MAX_ROW_LIMIT,
  type RetentionLimits,
} from '@airouter/storage';

export interface AppConfig extends RetentionLimits {
  /** NFR-16：常量，不接受 env 覆盖；改绑其它地址必须走变更评估并恢复完整鉴权。 */
  host: '127.0.0.1';
  port: number;
  databaseUrl?: string;
  /**
   * D-17 / ADR-018：上游 Key 明文存储，不做静态加密。
   *
   * 这个字段存在是为了让启动日志能如实说明"密钥怎么存的"——
   * 而不是像以前那样输出一个恒为 false 的 masterKeyConfigured，
   * 那个字段在不再需要主密钥之后只会误导人以为"没配好"。
   */
  secretStorage: 'plaintext';
  /**
   * FR-18 / 需求方 2026-11-07 容量裁决：日志与分钟聚合两表对称保留天数。
   * 默认 8 天（FR-18 短保留口径），上限 MAX_RETENTION_DAYS 防误填。
   */
  retentionDays: number;
  /**
   * 自动清理周期（分钟）。
   *
   * 取 1 分钟而不是 6 小时/15 分钟，是**按清理速率算出来的**，不是拍脑袋：
   * 30 min 压测实测写入 241.2 RPS，一行 `request_logs` 含索引实测 459.6 B。
   * 每轮清理预算 50 批 × 1000 = 5 万行（实测 20 批仅耗 121 ms，远在 2 s 墙钟内）。
   * 若周期设成 15 min，等效清理速率只有 50,000/900 ≈ 56 行/s，
   * **低于写入速率**，行数会单调增长，所谓「5 万行硬上限」只是纸面数字 ——
   * 按实测体积约 1.4 小时就能把表推到 500 MB。
   * 周期 60 s 时等效速率 833 行/s（写入的 3.5 倍），
   * 稳态溢出 = 60 s × 241 RPS ≈ 1.45 万行 ≈ 6.6 MB，
   * 表稳定在 ~6.5 万行 / 30 MB，距 500 MB 有 17 倍余量。
   */
  retentionCleanupIntervalMin: number;
  /**
   * 请求体上限（字节）。FR-02 / NFR-19。
   *
   * ── 为什么必须有这一项 ──
   * Fastify 默认 `bodyLimit` 是 **1 MiB**，而原项目（FastAPI）**从不限制**。
   * 迁移过来后这个默认值变成了一个隐性的功能退化：实测一张
   * **1 MB 的截图**（base64 后约 1.37 MB）就会被 413 拒绝，
   * 而"把截图丢给 agent 看"是这个网关最常见的使用方式之一。
   *
   * 实测口径（见 docs/21 §22）：
   *   - 典型 agent 请求（40 tools + 20 轮对话 + 代码）≈ 0.08 MiB
   *   - 贴 10 个 30 KB 文件做整仓分析 ≈ 0.33 MiB
   *   - 单张 1 MB 截图（base64）≈ 1.37 MiB
   *   - **长会话的 agent 历史 transcript ≈ 40.6 MiB**（工具调用占 30 MiB）
   *
   * 默认 64 MiB：**按长会话真实体量定，不是按截图定**。
   * 第一版取 16 MiB 是按"三五张截图"估的，但长会话的真凶是工具调用历史 ——
   * 一轮任务里每个工具返回都可能几十 KB，几十轮就上去了。
   * 峰值内存约为 body 的 2 倍（实测），64 MiB → 约 128 MiB，可接受。
   */
  bodyLimitBytes: number;
  /**
   * 选路策略（FR-10）。
   *
   * 为什么让它可配：三种策略对应三种**使用形态**，不是口味偏好 ——
   *  - `priority`：主备切换。配了 priority 就是"先用这个，挂了再用那个"
   *  - `round_robin`：按请求数轮转。适合大量短请求 + 多 Key 摊配额
   *  - `least_conn`：按在途数选最闲的。适合长流式请求（agent 场景），
   *    因为按请求数轮转会让"还挂着的那条 Key"继续被选中
   *
   * 默认 `priority`：单人自用的核心诉求是主备可预期，而不是自动负载均衡。
   * 想摊配额的人会明确去选另外两个，而不是被默认值悄悄改变行为。
   */
  routeStrategy: RouteStrategy;
  /**
   * 已启用的运行时插件 id 列表（D-31）。
   *
   * ── 为什么现在必须有这个配置 ──
   * 运行时插件的代码**只在启动时 import**（原因见 runtime-registry.ts：
   * 热替换会影响所有已持有引用的调用点）。而 import 的前提是"已启用"，
   * 这个事实必须有地方表达 —— 否则 `plugins/runtime/autoclaw/` 放着
   * 一份完好的插件，网关永远回 `not enabled`，而使用者找不到任何开关。
   *
   * ── 为什么用环境变量而不是写库 ──
   * 启用状态决定"进程启动时加载什么代码"，属于**启动期**配置；
   * 写库会让它变成运行期可变，进而需要一套热加载机制 ——
   * 那个机制的复杂度与风险都远超收益（一次重启的代价）。
   *
   * 空数组是默认：**默认不执行任何第三方代码**，与 D-30 的口径一致。
   */
  enabledRuntimePlugins: string[];
  /**
   * 数据面说 OpenAI **Responses** 的插件 id（D-58，逗号分隔）。
   *
   * ── 为什么必须是显式配置，而不是看 baseURL 猜 ──
   * AStudio 的真实端点是 `/model-gateway/v1/responses`，但它 loader 给出的
   * baseURL 是 `/model-gateway/v1` —— **路径里没有 responses 字样**。
   * 而带 `gateway` / `v1` 的通道绝大多数是 chat。按形状猜必然误判，
   * 误判的代价是把一条正常 chat 通道改写成 Responses：全通道 400，
   * 且错误来自上游，指不回配置。
   *
   * 所以只让被点名的插件行为改变，其余一个字节不动。
   * 空数组是默认：**不桥接任何插件**，与改动前行为逐字一致。
   */
  responsesChannels: string[];
}

/** 选路策略枚举（与 core 的 RouteOrdering 同集合，在此重复声明是为了让配置层不依赖 core） */
export type RouteStrategy = 'priority' | 'round_robin' | 'random' | 'least_conn';

const ROUTE_STRATEGIES: readonly RouteStrategy[] = ['priority', 'round_robin', 'random', 'least_conn'];

const HOST = '127.0.0.1' as const;
const DEFAULT_PORT = 39000;
const DEFAULT_CLEANUP_INTERVAL_MIN = 1;
/** 默认按优先级（主备语义）：使用者配了 priority 就是明确表达了主备关系。 */
const DEFAULT_ROUTE_STRATEGY: RouteStrategy = 'priority';

/**
 * 请求体上限默认值 **64 MiB**。
 *
 * ── 为什么不是 1 MiB（Fastify 默认值）──
 * 原项目（FastAPI）从不限制，迁移后这行 `bodyLimit: 1_048_576` 把
 * 一个原本不存在的限制引了进来，且**测试永远发现不了**（请求都几百字节）。
 * 真实后果：长会话直接收不到响应 —— 实测本机一个 agent 会话的历史
 * transcript 已达 **40.6 MiB**（其中 function_call/result 占 30 MiB），
 * 1 MiB 下每一条都必然 413。
 *
 * ── 为什么第一次修成 16 MiB 仍然不够 ──
 * 16 MiB 是按"三五张截图 + 长对话"估的，但**长会话的真凶是工具调用历史**，
 * 不是截图：一轮 agent 任务里每个工具的返回都可能几十 KB，几十轮就上去了。
 * 40.6 MiB 的实测值直接否掉了 16 MiB —— 换个默认值等于换个地方再撞一次墙。
 *
 * ── 内存代价实测（node --expose-gc，rss 口径）──
 *   16 MiB body → 字符串阶段 +16 MiB，parse 后 +32 MiB（约 2×）
 *   64 MiB body → 字符串阶段 +32 MiB，parse 后 +64 MiB（约 2×）
 * 即峰值约为 body 的 2 倍。单人自用进程基线上百 MB，多 128 MiB 可接受；
 * 而 1 GB 会真 OOM，所以上界仍是硬约束。
 */
const DEFAULT_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
/** 下界：低于它连"40 tools + 20 轮对话"（实测 0.08 MiB）都会紧张 */
const MIN_BODY_LIMIT_BYTES = 256 * 1024;
/**
 * 上界 **256 MiB**。
 *
 * 不再卡 64 MiB 的理由：默认值本身已是 64 MiB，上界若与之相等，
 * "可配"就成了空话（只能调小）。而实测内存是 2×，256 MiB body
 * 峰值约 512 MiB —— 单人自用机器扛得住，且它覆盖"贴几十张截图 +
 * 超长工具历史"的极端场景。
 *
 * 为什么必须有上界：body 是**整段读进内存再 `JSON.parse`** 的
 * （没有流式解析），不设限等于把 OOM 的权力交给调用方。
 * 再往上应该走文件上传，而不是把网关当传输通道。
 */
const MAX_BODY_LIMIT_BYTES = 256 * 1024 * 1024;
/**
 * 自动清理周期的安全上界（分钟）—— 代码硬约束，不是文档建议。
 *
 * 推导（数字来自 docs/21 §10 实测）：
 *   单轮清理预算 = 50 批 × 1000 行 = 50,000 行（实测 20 批仅 121 ms，远在 2 s 内）；
 *   压测写入峰值 = 241.2 RPS；
 *   要让「清理速率 ≥ 写入速率」：50,000 / (interval × 60) ≥ 241.2
 *   ⇒ interval ≤ 3.46 min，取整并留余量 ⇒ **3 min**。
 *
 * 超过 3 min，等效清理速率跌破写入速率，行数上限就重新变成纸面数字，
 * 表会单调增长 —— 正是需求方旧系统 DB 涨到近 1 GB 的成因。
 * 原先允许 1..1440 等于把安全关键参数完全交给使用者，`.env.example`
 * 里的一句提醒拦不住误配，所以改为启动即拒绝。
 *
 * 更短的周期没有副作用：无超量行时每轮只做一次 index-only 边界扫描，
 * 成本可忽略；因此即使 `RETENTION_MAX_LOG_ROWS` 调大，也不放宽此上界。
 */
const MAX_CLEANUP_INTERVAL_MIN = 3;

/** 有界整数解析：显式填错必须报错，不能静默回落到默认值。 */
function parseBoundedInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${key} must be an integer in ${min}..${max}, got ${raw}`);
  }
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawPort = env.PORT ?? String(DEFAULT_PORT);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer in 1..65535, got ${rawPort}`);
  }
  const retentionDays = parseBoundedInt(
    env, 'RETENTION_DAYS', DEFAULT_RETENTION_DAYS, 1, MAX_RETENTION_DAYS
  );
  const retentionCleanupIntervalMin = parseBoundedInt(
    env, 'RETENTION_CLEANUP_INTERVAL_MIN', DEFAULT_CLEANUP_INTERVAL_MIN, 1, MAX_CLEANUP_INTERVAL_MIN
  );
  const maxLogRows = parseBoundedInt(
    env, 'RETENTION_MAX_LOG_ROWS', DEFAULT_MAX_LOG_ROWS, MIN_ROW_LIMIT, MAX_ROW_LIMIT
  );
  const bodyLimitBytes = parseBoundedInt(
    env, 'BODY_LIMIT_BYTES', DEFAULT_BODY_LIMIT_BYTES, MIN_BODY_LIMIT_BYTES, MAX_BODY_LIMIT_BYTES
  );
  /**
   * 策略必须是白名单内的值：拼错（`round-robin` / `leastconn` / 大小写不对）
   * 如果静默回落到 `priority`，使用者会以为"配了轮转但其实没有" ——
   * 这正是 rrCursor 之前没接线时最难发现的那类失效。宁可启动即拒绝。
   */
  const rawStrategy = env.ROUTE_STRATEGY;
  let routeStrategy: RouteStrategy = DEFAULT_ROUTE_STRATEGY;
  if (rawStrategy !== undefined) {
    const normalized = rawStrategy.trim().toLowerCase();
    if (!ROUTE_STRATEGIES.includes(normalized as RouteStrategy)) {
      throw new Error(
        `ROUTE_STRATEGY must be one of ${ROUTE_STRATEGIES.join(' / ')}, got ${rawStrategy}`
      );
    }
    routeStrategy = normalized as RouteStrategy;
  }
  return {
    host: HOST,
    port,
    databaseUrl: env.DATABASE_URL,
    secretStorage: 'plaintext',
    retentionDays,
    retentionCleanupIntervalMin,
    maxLogRows,
    bodyLimitBytes,
    routeStrategy,
    enabledRuntimePlugins: parsePluginIds(env.RUNTIME_PLUGINS),
    responsesChannels: parsePluginIds(env.RESPONSES_PLUGINS),
  };
}

/**
 * 解析 `RUNTIME_PLUGINS`（逗号分隔的插件 id）。
 *
 * ── 为什么这里**不做格式硬校验** ──
 * 与 `ROUTE_STRATEGY` 不同：那个是枚举，拼错一定是错的；而这里写的是
 * 插件 id，是否有效取决于 `plugins/runtime/` 下实际有什么。
 * 在这里拒绝一个"暂时还不存在的 id"会让"先配环境、再放插件"
 * 这个完全正常的顺序变成启动失败。
 *
 * 拼错 id 的后果是"那个插件没被加载"，而 `GET /plugins/:id/auth`
 * 会明确回 `not enabled`，并且启动日志会列出 unloaded 的清单 ——
 * 可观测性足够，不需要用启动失败来表达。
 */
function parsePluginIds(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((x) => x.trim())
    /* 空段（`,,` 或尾逗号）直接丢弃，不产生空 id */
    .filter((x) => x.length > 0);
}
