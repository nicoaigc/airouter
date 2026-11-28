/**
 * PRD §10.1 核心实体（v2.2）。唯一事实源；迁移由 drizzle-kit generate 生成。
 * 时间全部 timestamptz / UTC（ADR-005）；密钥只存密文 / 哈希（NFR-02）。
 */
import {
  bigint, boolean, doublePrecision, index, integer, jsonb,
  pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';

// schema.ts 会被 drizzle-kit 单独打包，故不引入任何 workspace 运行时/类型依赖。
type UsageMode = 'native' | 'estimated' | 'unknown';

/**
 * 账户级熔断配置。与 core 的 CircuitPolicyConfig 字段保持一致，但不 import ——
 * schema.ts 会被 drizzle-kit 单独打包，引入 workspace 类型会破坏那条边界。
 * contracts 层的 zod 会再做一次独立校验，两处结构靠测试对齐。
 */
type CircuitPolicyConfig = {
  enabled: boolean;
  transientFreezeSeconds: number;
  failureThreshold: number;
  escalationFreezeSeconds: number;
  successThreshold: number;
};

const utc = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const accounts = pgTable('accounts', {
  accountPk: uuid('account_pk').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  providerType: text('provider_type').notNull(),
  openaiBaseUrl: text('openai_base_url'),
  anthropicBaseUrl: text('anthropic_base_url'),
  anthropicAuthStyle: text('anthropic_auth_style'),
  anthropicStreamProtocol: text('anthropic_stream_protocol'),
  /**
   * 该账户对应的运行时插件 provider id（D-31）。
   *
   * ── 为什么需要单独一列，而不是从 provider_type 推 ──
   * `provider_type` 只编码了插件 id（`plugin:autoclaw`），而一个插件包
   * 可能声明**多个** provider（AutoClaw 的国内版 `autoclaw-cn` 与国际版
   * `autoclaw`，两者是不同账号、不同 host、token 不能互替）。
   * 从 id 猜 provider 会退化成"取第一个" —— 那会把国内账号的请求
   * 发到国际 host 上，表现为"token 无效"，而真实原因是选错了通道。
   *
   * 非插件账户为 null，语义明确：只有运行时插件账户才有这个字段。
   */
  pluginProvider: text('plugin_provider'),
  /**
   * 该账户使用哪一份插件凭据槽位（D-37）。
   *
   * 同一个插件可以登录多个账号：每个账号一行 accounts、一份凭据。
   * 这一列就是账户 → 凭据的关联键；`null` 等价于 `default`
   * （迁移前已有的账户没有这一列，必须保持单账号时的行为不变）。
   *
   * 不用 accountPk 直接做凭据键：启用时账户还不存在、登录会话就已经能
   * 产生凭据；而且账户被删后重建，凭据应该仍能被认出来。
   */
  pluginSlot: text('plugin_slot'),
  status: text('status').notNull().default('active'),
  /**
   * 账户级熔断策略。null = 用全局默认策略；不配的账户行为完全不变。
   * 用 jsonb 而不是五列标量：这是一组"一起读写"的参数，拆列会让
   * PATCH 的"不改 vs 清空"语义很难表达，也徒增迁移次数。
   */
  circuitPolicy: jsonb('circuit_policy').$type<CircuitPolicyConfig>(),
});

export const accountApiKeys = pgTable('account_api_keys', {
  keyPk: uuid('key_pk').primaryKey().defaultRandom(),
  // 评审 RV-15：原 schema 全表无外键，删账户后 Key / 绑定 / 目录会留成孤儿。
  // 删除策略取 cascade：账户消失时其 Key 与绑定必须一并消失，避免选中已删账户。
  accountPk: uuid('account_pk').notNull()
    .references(() => accounts.accountPk, { onDelete: 'cascade' }),
  /**
   * v2.4 / D-17：**明文存储**（需求方 2026-11-06「密钥不加密都可以，本身就是自己用」）。
   *
   * 列名从 `secret_ciphertext` 改为 `secret_plain`，因为存明文却叫 ciphertext
   * 是最容易误导后来者的名字 —— 它会让人以为"已经加密了，可以放心"。
   * 宁可名字刺眼，也不要假的安全感。
   *
   * 因此配套约束更严：本列**绝不允许**出现在任何 API 响应、日志、导出中
   * （FR-03 的脱敏部分一条不放松）。读取只走 pickActiveKey()，
   * 且调用点必须紧邻上游投递，不得缓存、不得进错误体。
   */
  secretPlain: text('secret_plain').notNull(),
  alias: text('alias'),
  status: text('status').notNull().default('active'),
  sortOrder: integer('sort_order').notNull().default(0),
  fingerprint: text('fingerprint').notNull(),
}, (t) => [index('account_api_keys_account_idx').on(t.accountPk)]);

export const clientApiKeys = pgTable('client_api_keys', {
  clientKeyPk: uuid('client_key_pk').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  // 评审 RV-20：哈希必须唯一，否则同一明文可登记成多条，用量归属会产生歧义。
  secretHash: text('secret_hash').notNull(),
  /**
   * 明文（D-61）。**保留 `secret_hash` 并继续用它做鉴权**，这一列只为展示。
   *
   * ── 为什么改回存明文 ──
   * 原设计是"明文只在创建时返回一次"，理由是单人本机应用最怕的
   * "密钥被别的进程读走"在本地并不成立 —— 能读这个库的进程，
   * 同样能读 `.env` 里的上游 Key，而后者一直就是明文（D-17 已裁定）。
   * 实际代价却是每换一个客户端（Claude Code / Cursor / 脚本）就得
   * 重新创建 Key 并把旧的作废，而使用者只是想"再看一眼"。
   *
   * ── 为什么不干脆删掉哈希、直接用明文比对 ──
   * 哈希那列有唯一索引，是"同一明文不能登记两条"这条约束的载体；
   * 而且鉴权路径（`findClientKeyByHash`）只按哈希查，改成明文比对
   * 就得动数据面热路径。多存 45 字节换"鉴权一行不改"是划算的。
   *
   * 可空：迁移前的历史行没有这一列的值，前端要能显示"不可查看（旧 Key）"。
   */
  secretPlain: text('secret_plain'),
  status: text('status').notNull().default('active'),
  scopes: jsonb('scopes').$type<string[]>().notNull().default([]),
}, (t) => [uniqueIndex('client_api_keys_secret_hash_unique').on(t.secretHash)]);

export const providerTypes = pgTable('provider_types', {
  typeKey: text('type_key').primaryKey(),
  strategyType: text('strategy_type').notNull(),
  config: jsonb('config').$type<Record<string, unknown>>(),
  builtIn: boolean('built_in').notNull().default(false),
});

export const modelAliases = pgTable('model_aliases', {
  alias: text('alias').primaryKey(),
  status: text('status').notNull().default('active'),
});

export const aliasBindings = pgTable('alias_bindings', {
  bindingPk: uuid('binding_pk').primaryKey().defaultRandom(),
  alias: text('alias').notNull().references(() => modelAliases.alias, { onDelete: 'cascade' }),
  accountPk: uuid('account_pk').notNull().references(() => accounts.accountPk, { onDelete: 'cascade' }),
  realModel: text('real_model').notNull(),
  priority: integer('priority').notNull().default(0),
  status: text('status').notNull().default('active'),
}, (t) => [uniqueIndex('alias_bindings_unique').on(t.alias, t.accountPk, t.realModel)]);

/**
 * 已应用的迁移记录（D-54）。
 *
 * ── 为什么必须有这么一张表 ──
 * 原先 `dev-fullstack.ts` 的判断是"库里有表就跳过全部迁移"，于是
 * **库里一旦建过，之后新增的迁移永远不跑**：加一列、加一张表都不会生效，
 * 而启动日志还理直气壮地说"已有 14 张表，跳过迁移"。
 *
 * 我这次加 `request_logs` 的四列时就撞上了：迁移文件生成了、代码也改了，
 * 启动后一读日志直接 500（列不存在），而没有任何地方提示"迁移没跑"。
 *
 * 更糟的是那些迁移 SQL 都**不幂等**（`CREATE TABLE` 无 `IF NOT EXISTS`、
 * `ADD COLUMN` 无 `IF NOT EXISTS`、还有 `DROP INDEX`），所以也不能简单地
 * "每次全跑一遍" —— 第二次启动就会 duplicate 失败。
 *
 * 所以需要按文件名逐条记账：跑过的记下来，没跑过的才执行。
 */
export const schemaMigrations = pgTable('schema_migrations', {
  /** 迁移文件名（含序号），如 `0006_bizarre_lyja.sql` */
  name: text('name').primaryKey(),
  appliedAt: utc('applied_at').notNull().defaultNow(),
});

/**
 * all_failed 时每个候选的失败摘要。
 *
 * 只放结构化字段：Key 前缀、账户名、真实模型、失败类型、状态码与短原因。
 * 不记完整密钥、请求正文或响应正文 —— 它回答"哪些候选为什么没成"，
 * 不回答"请求说了什么"。写库前还有一次截断兜底（capFailureCandidates）。
 */
export type FailureCandidateSummary = {
  key?: string;
  account?: string;
  model?: string;
  kind: string;
  status?: number;
  reason: string;
};

export const requestLogs = pgTable('request_logs', {
  traceId: text('trace_id').primaryKey(),
  startedAt: utc('started_at').notNull(),
  firstChunkAt: utc('first_chunk_at'),
  endedAt: utc('ended_at'),
  statusCode: integer('status_code'),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cachedTokens: integer('cached_tokens').notNull().default(0),
  keyPk: uuid('key_pk'),
  clientKeyPk: uuid('client_key_pk'),
  /**
   * 真正被投递到的账户（D-54）。
   *
   * ── 为什么要把 UUID 换成"能看懂"的东西 ──
   * 原来只有 `key_pk`，而它是个 UUID —— 在日志页上显示 `cb8a2eeb` 这种
   * 八位前缀，使用者完全无法回答"这次请求打到哪个供应商了"。
   * 而这个问题恰恰是排查降级、配额、熔断时**第一个**要问的。
   *
   * `account_pk` 保留了机器可 join 的能力；展示名（`account_name`）
   * 单独存一份，是因为账户可以被改名或删除 —— 日志是**历史事实**，
   * 不该因为账户后来改叫别的名字就跟着变。
   */
  accountPk: uuid('account_pk'),
  accountName: text('account_name'),
  /**
   * 客户端请求的模型别名（`ai/glm-5.3-flash` 这种）与上游真实模型名（D-54）。
   *
   * 两者都要存，因为降级时它们会分离：别名不变，但真实模型可能从
   * `glm-5.3-flash` 换成 `zai_glm-5.3-flash`。只存一个都回答不了
   * "我请求的是 A，最后实际用了 B 的哪个模型"。
   *
   * 原先表里**一个都没有**，前端只好把「请求画像」的列名写成
   * "请求画像"并在注释里承认"日志表没有 model 列，所以不能叫模型" ——
   * 这是个被接受下来的缺陷，不是设计取舍。
   */
  model: text('model'),
  realModel: text('real_model'),
  fallbackCount: integer('fallback_count').notNull().default(0),
  errorSource: text('error_source'),
  /**
   * 是否成功（2xx）。
   *
   * 为什么要有这个冗余列，而不是靠 `status_code between 200 and 299` 现算：
   * 成功率是**分钟级**指标，要靠它聚合出时间序列。用表达式计算无法建
   * 普通索引，每次按窗口扫明细表；而 `request_logs` 保留 30 天、
   * 量级几十万行，仪表盘每分钟刷新时全扫会很痛。
   *
   * 允许为 null：M1 之前写入的历史行没有这个值，聚合时视为未知而非失败 ——
   * 把 null 当失败会让历史口径突然变差，比缺失更有害。
   */
  isSuccess: boolean('is_success'),
  converterVersion: text('converter_version'),
  idempotencyKey: text('idempotency_key'),
  usageMode: text('usage_mode').$type<UsageMode>().notNull().default('native'),
  pluginId: text('plugin_id'),
  /**
   * v2.3 / D-14 / FR-29：请求画像。正文零存储后的排查补偿。
   * 只允许整数与枚举（消息数、角色序列、体积、工具名、特性位），
   * 单条上限 512 B；**不得写入任何消息文本、工具参数值或图片数据**。
   * 全表也刻意不提供 request_body / response_body 列，且不预留。
   */
  requestShape: jsonb('request_shape').$type<Record<string, unknown>>(),
  /**
   * all_failed 专属：503 响应 details.candidates 的落库副本。
   * 非 all_failed 请求为 null；历史行为 null，不回填、不猜。
   */
  failureCandidates: jsonb('failure_candidates').$type<FailureCandidateSummary[]>(),
}, (t) => [
  index('request_logs_started_idx').on(t.startedAt),
  /**
   * 成功率聚合专用：(started_at, is_success) 复合索引。
   *
   * 聚合查询形如「某窗口内 group by 分钟, is_success」，
   * 复合索引可让整个扫描只走索引不回表 —— 这正是把它做成冗余列的目的。
   */
  index('request_logs_success_idx').on(t.startedAt, t.isSuccess),
]);

export const requestStatsMinute = pgTable('request_stats_minute', {
  bucketUtc: utc('bucket_utc').notNull(),
  model: text('model').notNull(),
  accountPk: uuid('account_pk').notNull(),
  clientKeyPk: uuid('client_key_pk').notNull(),
  keyPk: uuid('key_pk').notNull(),
  usageMode: text('usage_mode').$type<UsageMode>().notNull().default('native'),
  requests: bigint('requests', { mode: 'number' }).notNull().default(0),
  success: bigint('success', { mode: 'number' }).notNull().default(0),
  inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
  outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
  cachedTokens: bigint('cached_tokens', { mode: 'number' }).notNull().default(0),
  latencySum: doublePrecision('latency_sum').notNull().default(0),
  latencyCount: bigint('latency_count', { mode: 'number' }).notNull().default(0),
}, (t) => [uniqueIndex('request_stats_minute_unique').on(
  t.bucketUtc, t.model, t.accountPk, t.clientKeyPk, t.keyPk, t.usageMode,
)]);

/**
 * 配额预占（FR-15 硬预占）——与分钟聚合是两套东西。
 *
 * 为什么必须单独一张表：`request_stats_minute` 是**请求结束后**才写的
 * （它记的是"实际发生了多少用量"）。而配额要在**请求发出前**判断，
 * 那时聚合表里还没有这一次。用聚合表做预占，等于永远慢一拍。
 *
 * 唯一键 (key_pk, window_start) 让"检查+预占"能用一条 UPSERT 完成 ——
 * 这是硬预占的关键：分成 select 再 update 两步，N 个并发会互相覆盖。
 */
export const quotaReservations = pgTable('quota_reservations', {
  reservationPk: uuid('reservation_pk').primaryKey().defaultRandom(),
  keyPk: uuid('key_pk').notNull(),
  /** 窗口起点（按窗口长度对齐后的绝对时间） */
  windowStart: utc('window_start').notNull(),
  /** 该窗口已预占的请求数 */
  reserved: bigint('reserved', { mode: 'number' }).notNull().default(0),
}, (t) => [uniqueIndex('quota_reservations_unique').on(t.keyPk, t.windowStart)]);

/** v2.1：取代 audit_logs，单人应用无 actor 维度。 */
export const operationTraces = pgTable('operation_traces', {
  tracePk: uuid('trace_pk').primaryKey().defaultRandom(),
  action: text('action').notNull(),
  target: text('target').notNull(),
  result: text('result').notNull(),
  atUtc: utc('at_utc').notNull(),
});

/** v2.2：默认全停；清单指纹用于启动校验。 */
export const pluginRegistry = pgTable('plugin_registry', {
  pluginId: text('plugin_id').primaryKey(),
  version: text('version').notNull(),
  permissions: jsonb('permissions').$type<Record<string, unknown>>().notNull(),
  enabled: boolean('enabled').notNull().default(false),
  fingerprint: text('fingerprint'),
  enabledAt: utc('enabled_at'),
});

/** v2.2：只读于选路，(account_pk, real_model) 唯一，只增不删。 */
export const modelCatalog = pgTable('model_catalog', {
  catalogPk: uuid('catalog_pk').primaryKey().defaultRandom(),
  accountPk: uuid('account_pk').notNull().references(() => accounts.accountPk, { onDelete: 'cascade' }),
  realModel: text('real_model').notNull(),
  displayName: text('display_name').notNull(),
  source: text('source').notNull().default('discovered'),
  status: text('status').notNull().default('active'),
  lastSeenAt: utc('last_seen_at').notNull(),
  meta: jsonb('meta').$type<Record<string, unknown>>(),
}, (t) => [uniqueIndex('model_catalog_unique').on(t.accountPk, t.realModel)]);

/** v2.2：每次刷新留痕；不记响应正文。 */
export const modelCatalogSyncRuns = pgTable('model_catalog_sync_runs', {
  runPk: uuid('run_pk').primaryKey().defaultRandom(),
  accountPk: uuid('account_pk').notNull().references(() => accounts.accountPk, { onDelete: 'cascade' }),
  startedAt: utc('started_at').notNull(),
  endedAt: utc('ended_at'),
  result: text('result').notNull().default('ok'),
  added: integer('added').notNull().default(0),
  unavailable: integer('unavailable').notNull().default(0),
  unchanged: integer('unchanged').notNull().default(0),
  errorCode: text('error_code'),
}, (t) => [index('model_catalog_sync_runs_started_idx').on(t.startedAt)]);

/**
 * 运行时插件的 OAuth 凭据（D-31）。
 *
 * ── 为什么不能塞进 account_api_keys ──
 * `account_api_keys.secret_plain` 的语义是「一个可直接用于投递的固定密钥」，
 * 而 OAuth 凭据是**三件套 + 元数据**：access（会过期）、refresh（一次性轮换）、
 * expires（绝对时刻），外加 `device_id` 这类续期时必须原样带回的字段。
 * 塞进单列只能靠拼 JSON 字符串，那就等于在"结构化"的表里放了一个非结构化字段，
 * 而 `pickSecretForDelivery` 会把它当成普通密钥直接发出去 —— 401 之后
 * 使用者根本看不出是"token 过期"还是"key 错了"。
 *
 * ── 为什么 refresh 也必须落库 ──
 * OAuth 的 refresh token 是**一次性**的：用掉之后旧的立即失效。
 * 如果只把新 access 写回、丢了新 refresh，那么下一次过期时手里握着一个
 * 已作废的 refresh，只能让使用者重新登录。这不是"优化"，是正确性要求。
 *
 * ── 明文存储 ──
 * 与 D-17 同口径（单人自用、密钥明文）。但本表**绝不允许**出现在任何
 * API 响应中：管理面只回 `hasAccess` / `expiresAt` / `accountId` 这类元数据，
 * 读取只走 `getPluginCredential()`，调用点必须紧邻投递或续期。
 */
export const pluginCredentials = pgTable('plugin_credentials', {
  credentialPk: uuid('credential_pk').primaryKey().defaultRandom(),
  pluginId: text('plugin_id').notNull(),
  /**
   * 插件的 provider id（如 `autoclaw` / `autoclaw-cn`）。
   *
   * 与 pluginId 一起做唯一键：同一个插件包可能声明多个 provider
   * （国内版 / 国际版），它们是**两个独立账号**，token 不能互相顶替。
   */
  provider: text('provider').notNull(),
  /**
   * 账号槽位（D-37）。同一个 (pluginId, provider) 可以登录 N 个账号，
   * 每个槽位一份独立凭据；`default` 是迁移前单账号数据的落点。
   *
   * 由服务端生成短 id 而不是用登录名/手机号：插件返回的 accountId
   * 可能是打码手机号、可能为空、也可能在续期时变化，拿它当主键
   * 会让"重新登录"悄悄变成"又多一个账号"。
   */
  slot: text('slot').notNull().default('default'),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token'),
  /** 绝对过期时刻（毫秒时间戳）；插件已按 skew 提前过，这里原样存 */
  expiresAt: bigint('expires_at', { mode: 'number' }),
  /** 登录态显示名（手机号打码 / 邮箱），仅供管理面展示 */
  accountId: text('account_id'),
  /**
   * 插件额外返回的字段（如 `device_id` / `uid`）。
   *
   * 必须原样保存并在续期时合并回去：AutoClaw 的 refresh **强依赖**
   * refresh token 里的 device_id claim，丢掉它下一次续期就 401。
   */
  meta: jsonb('meta').$type<Record<string, unknown>>(),
  updatedAt: utc('updated_at').notNull(),
}, (t) => [uniqueIndex('plugin_credentials_unique').on(t.pluginId, t.provider, t.slot)]);

/**
 * 插件更新检查的最近一次结论（D-62 每日自动检查）。
 *
 * 不挂在 plugin_registry 下：检查结果对**磁盘上装了什么**负责，
 * 而 registry 是授权表，老插件/声明式插件可能没有行。
 * 一个插件一行，覆盖写；卸载时由清理逻辑删除。
 */
/**
 * 插件签到结果的当日快照（D-65 的可观测补充）。
 *
 * 签到改的是**上游**状态，网关自己没有"今天签没签"的权威信息；
 * 唯一可靠的来源是那次签到调用的返回。所以每次签到（自动/手动）都把
 * outcome 落一行，管理面只读这张表 —— 打开总览不会触发任何上游请求。
 *
 * day 用 Asia/Shanghai 的日历日：签到活动按使用者本地日重置，
 * UTC 日会在每天早上 8 点前把"昨天已签"错记成"今天未签"。
 */
export const pluginCheckinResults = pgTable('plugin_checkin_results', {
  pluginId: text('plugin_id').notNull(),
  accountPk: text('account_pk').notNull(),
  day: text('day').notNull(),
  ok: boolean('ok').notNull(),
  /** 插件原始 outcome（claimed / done / already / …），原样保留供核对 */
  outcome: text('outcome'),
  /** classifyOutcome 的归类，前端按它判定"今天算不算签过" */
  checkinClass: text('checkin_class').notNull(),
  credit: integer('credit'),
  message: text('message'),
  checkedAt: utc('checked_at').notNull(),
}, (t) => [primaryKey({ columns: [t.pluginId, t.accountPk, t.day] })]);

export const pluginUpdateChecks = pgTable('plugin_update_checks', {
  pluginId: text('plugin_id').primaryKey(),
  verdict: text('verdict').notNull(),
  /** 完整的 PluginUpdateInfo，原样存：状态端点直接回给前端，不再拼装 */
  info: jsonb('info').$type<Record<string, unknown>>().notNull(),
  checkedAt: utc('checked_at').notNull(),
});

export const schema = {
  accounts,
  accountApiKeys,
  clientApiKeys,
  providerTypes,
  modelAliases,
  aliasBindings,
  requestLogs,
  requestStatsMinute,
  operationTraces,
  pluginRegistry,
  pluginCredentials,
  pluginCheckinResults,
  pluginUpdateChecks,
  modelCatalog,
  modelCatalogSyncRuns,
  /**
   * 迁移记账表（D-54）。
   *
   * 它必须进这份清单，否则「表清单」的断言会看不出它的存在 ——
   * 而清空/重置数据库的脚本正是照这份清单逐个 truncate，
   * 漏掉它会让"重建库"之后记账还在，新库被误判成"迁移全跑过"。
   */
  schemaMigrations,
};

export const EXPECTED_TABLES = Object.keys(schema);
