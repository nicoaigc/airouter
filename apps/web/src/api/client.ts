/**
 * 管理面 API 客户端。
 *
 * 三件事集中在这里，避免散落到各个页面：
 *
 * 1. **两个必需的请求头**。管理面写操作要求 `X-Airouter-Local: 1` +
 *    `Content-Type: application/json`（ADR-014 本机边界）。少一个就 403，
 *    而 403 的错误信息不会告诉你少了哪个头 —— 所以必须在客户端统一补。
 * 2. **错误体解析**。后端统一返回 `{ error: { code, message, trace_id } }`。
 *    页面需要能区分「字段校验失败」和「服务不可用」，因此这里把 code
 *    与 fields 都提取出来，而不是只 throw 一个 Error。
 * 3. **trace_id 透出**。出问题时使用者要把 trace_id 贴给我看，
 *    所以错误对象里必须带着它。
 */

/** 与后端 ERROR_CODES 对齐的常用码（只列前端需要分支处理的） */
export type ApiErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'duplicate'
  | 'forbidden'
  | 'storage_unavailable'
  | 'model_not_found'
  | 'internal_error'
  | string;

export interface ApiFieldError {
  path: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly traceId: string;
  readonly fields: ApiFieldError[];

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    traceId: string,
    fields: ApiFieldError[] = []
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.traceId = traceId;
    this.fields = fields;
  }

  /** 面向用户的单行说明：优先展示字段级错误，那比"invalid request body"有用得多 */
  get display(): string {
    if (this.fields.length > 0) {
      return this.fields.map((f) => `${f.path}: ${f.message}`).join('；');
    }
    return this.message;
  }
}

const BASE = '/api/v1/admin';

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  /** 查询参数；undefined / null 的项会被跳过 */
  query?: Record<string, string | number | undefined | null>;
}

function buildQuery(query?: Record<string, string | number | undefined | null>): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = {
    // Host 由浏览器填（本就是本机地址），这里必须补的是另外两个
    'X-Airouter-Local': '1',
    'Content-Type': 'application/json',
  };

  const res = await fetch(`${BASE}${path}${buildQuery(opts.query)}`, {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });

  // 204 或空体：DELETE 可能返回空
  const text = await res.text();
  if (!res.ok) {
    let code: ApiErrorCode = 'internal_error';
    let message = `请求失败（HTTP ${res.status}）`;
    let traceId = String(res.headers.get('X-Trace-Id') ?? '');
    let fields: ApiFieldError[] = [];
    try {
      const parsed = JSON.parse(text) as {
        error?: { code?: string; message?: string; trace_id?: string; details?: { fields?: ApiFieldError[] } };
      };
      if (parsed.error) {
        code = parsed.error.code ?? code;
        message = parsed.error.message ?? message;
        traceId = parsed.error.trace_id ?? traceId;
        fields = parsed.error.details?.fields ?? [];
      }
    } catch {
      // 非 JSON 错误体（如代理返回的 HTML）：保留原始文本前 200 字，便于排查
      if (text) message = `${message}: ${text.slice(0, 200)}`;
    }
    throw new ApiError(res.status, code, message, traceId, fields);
  }

  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}

/* ── 与后端契约对齐的类型（手写，不引 zod 到前端以免包体变大） ── */

export interface AccountKeyView {
  keyPk: string;
  accountPk: string;
  masked: string;
  alias: string | null;
  status: string;
  sortOrder: number;
  fingerprint: string;
}

export interface AliasRow {
  alias: string;
  status: string;
  bindingCount: number;
}

export interface BindingView {
  bindingPk: string;
  alias: string;
  accountPk: string;
  accountName: string;
  realModel: string;
  priority: number;
  status: string;
}

export interface ClientKeyView {
  clientKeyPk: string;
  name: string;
  status: string;
  scopes: string[];
  /**
   * 明文（D-61）。`null` = 迁移前创建的旧 Key，明文从未落库，取不回来。
   * 前端要据此显示"旧 Key 不可查看"，**不要**当成空字符串处理。
   */
  secretPlain: string | null;
}

export interface ClientKeyCreated extends ClientKeyView {
  /** 兼容旧字段；与 secretPlain 同值 */
  secret: string;
}

/**
 * 日志与统计的类型外置（D-56）。
 * `client.ts` 贴着 800 行门禁，与 catalog-types / plugin-auth-types 同一套路。
 */
import type { LogsPage, StatsResponse } from './log-types';
export type { RequestLogRow, LogsPage, StatsResponse } from './log-types';
import type { CircuitsResponse, CircuitResetResponse } from './circuit-types';
export type { AccountCircuitPolicy, CircuitRow, CircuitsResponse, CircuitResetResponse } from './circuit-types';
import type { AccountRow } from './account-types';
export type { AccountRow } from './account-types';

export interface SuccessTimelinePoint {
  minute: string;
  success: number;
  failed: number;
  /** 该分钟桶的成功率；null 表示该分钟没有可判定的请求 */
  successRate: number | null;
}

/* ── 告警（FR-20）：查询派生，无状态机、无"已恢复"概念 ── */

export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface DerivedAlert {
  kind: string;
  severity: AlertSeverity;
  message: string;
  scope: { from: string; to: string };
  hint?: string;
}

export interface AlertsResponse {
  from: string;
  to: string;
  alerts: DerivedAlert[];
  summary: { total: number; critical: number; warning: number; info: number };
  basis: {
    totalRequests: number;
    successRate: number | null;
    byStatus: Array<{ statusCode: number | null; count: number }>;
  };
}

/* ── 配置迁移（FR-06）── */

/**
 * 导出包。页面只做「原样回传」，不逐项解释字段 ——
 * 逐项解析等于在前端复制一份服务端契约，改动必然漂移。
 */
export interface ExportBundle {
  formatVersion: number;
  exportedAt: string;
  schemaHint: string;
  accounts: Array<Record<string, unknown>>;
  aliases: Array<Record<string, unknown>>;
  providerTypes?: Array<Record<string, unknown>>;
}

export interface ImportConflict {
  kind: string;
  key: string;
  reason: string;
}

export interface ImportPlan {
  accountsToAdd: { active: number; disabled: number };
  aliasesToAdd: number;
  bindingsToAdd: number;
  providerTypesToAdd: number;
  conflicts: ImportConflict[];
  skipped: ImportConflict[];
  summary: string;
}

export interface DryRunResult {
  dryRun: true;
  summary: string;
  plan: ImportPlan;
  accountsNeedingKeys: Array<{ name: string; keyCount: number }>;
  containsNoSecrets: boolean;
}

export interface ApplyResponse {
  dryRun: false;
  summary: string;
  applied: {
    accountsCreated: number;
    aliasesCreated: number;
    bindingsCreated: number;
    providerTypesCreated: number;
    bindingsSkipped: Array<{ alias: string; accountName: string; reason: string }>;
  };
  conflicts: ImportConflict[];
  skipped: ImportConflict[];
  accountsNeedingKeys: Array<{ name: string; keyCount: number }>;
}

/* ── 操作留痕 / 保留期 ── */

export interface OperationTrace {
  tracePk: string;
  action: string;
  target: string;
  result: string;
  atUtc: string;
}

export interface RetentionStatus {
  retentionDays: number;
  maxLogRows: number;
  totalLogs: number;
  totalStats: number;
  /** 日志行数已超过硬上限：真告警，说明清理速度追不上写入速度 */
  overRowLimit: boolean;
  /** 决定本次截止点的是时间阈值还是行数阈值 */
  triggeredBy: 'time' | 'rows';
  cutoff: string;
  timeCutoff: string;
  rowCutoff: string | null;
  expiredLogs: number;
  expiredStats: number;
}

export interface RetentionCleanup {
  retentionDays: number;
  cutoff: string;
  timeCutoff: string;
  rowCutoff: string | null;
  triggeredBy: 'time' | 'rows';
  logsDeleted: number;
  statsDeleted: number;
  truncated: boolean;
  durationMs: number;
}


/* ── 插件（FR-23/24/25）── */

/**
 * 插件四维状态（PRD §3.1）。**判定在后端**，前端只做文案映射 ——
 * 前端自行推导必然与后端漂移（D-32 的教训）。
 */
export type PluginState =
  | 'installed_disabled'
  | 'awaiting_restart'
  | 'loaded_no_credential'
  | 'ready'
  | 'load_failed'
  | 'stopped_code_resident'
  /** 磁盘上没有目录（被手工删除或卸载不完整）—— 主操作是清理/重装 */
  | 'missing_on_disk';

export interface PluginSummary {
  id: string;
  version: string;
  /** **代码是否在进程里**（语义未变，别拿它当"授权"用） */
  enabled: boolean;
  /**
   * DB 授权（`plugin_registry.enabled`）。
   * 与 `enabled` 正交：授权了但没加载 = 待重启；加载了但没授权 = 代码驻留。
   */
  authorized: boolean;
  /** 磁盘目录是否存在（卸载后为 false，但 entry 仍在列表里） */
  present: boolean;
  codeLoaded: boolean;
  /** 卸载/停用后代码仍在内存中：执行权限要重启才真正撤销 */
  codeResident: boolean;
  credentialsPresent: boolean;
  /** REQ-21：DB 指纹与磁盘清单不一致（插件被外部修改过） */
  manifestModified: boolean;
  state: PluginState;
  protocols: string[];
  permissions: {
    readablePaths: string[];
    allowedOutboundHosts: string[];
    mayDecryptSecrets: boolean;
    mayReadSystemCredentials: boolean;
  };
  fingerprint: string | null;
  autoDiscovery: boolean;
  /**
   * 执行模型。`declarative` 只读文件，`runtime` 会执行第三方代码 ——
   * 两者的风险提示完全不同，页面必须分开讲，不能合成一个"插件"标签。
   */
  executionModel?: 'declarative' | 'runtime';
  /** 运行时插件声明的 provider（声明式为空） */
  providers?: string[];
  loginHints?: string[];
  /** 运行时入口的固定哈希（前 16 位），供人工核对 */
  pinnedSha256?: string | null;
  /**
   * 账号数 / 已登录账号数（D-41）。账号是容器、登录挂在账号上，
   * 卡片据此说实话说「2 个账号 · 1 个已登录」，而不是给一个不指定账号的「登录」。
   */
  accountCount?: number;
  loggedInCount?: number;
  /** 运行时插件的加载错误；null 表示加载成功或未启用 */
  loadError?: string | null;
  /** 安装时的原始文件名（只作追溯，绝不参与路径） */
  originalFilename?: string | null;
}

export interface PluginListResponse {
  data: PluginSummary[];
  meta?: {
    /** 授权了但代码未加载的插件数 —— 顶部横幅的口径（REQ-12） */
    restartPending: number;
    /**
     * 加载失败的插件数。**与 `restartPending` 分开显示** ——
     * 待重启的是"重启就好"，加载失败的是"重启也修不好"，
     * 并成一句话会给出错误的建议。
     */
    loadFailed: number;
  };
}

/** 在线市场类型放在独立文件里：本文件已贴着 800 行门禁（D-36） */
import type {
  MarketplaceList, MarketplaceFetchResult,
  PluginPackageFile, PluginPackageFileFact,
} from './marketplace-types';
export type {
  MarketplaceEntry, MarketplaceList, MarketplaceFetchResult,
  PluginPackageFile, PluginPackageFileFact,
} from './marketplace-types';

/** 登录 / 账号类型同样外置：本文件贴着 800 行门禁（D-37） */
import type {
  PluginAuthState, LoginSessionView, PluginAccountView, PluginEnableResult, PluginAccountActionResult,
} from './plugin-auth-types';
export type {
  PluginAuthMethod, PluginAuthMethodGroup, PluginCredentialSummary,
  PluginAuthState, LoginState, LoginSessionView, PluginAccountView, PluginEnableResult,
  PluginAccountActionResult,
} from './plugin-auth-types';

/** 插件更新检查类型外置（D-62）：同样为了 800 行门禁 */
import type { PluginUpdateCheck } from './update-types';
export type {
  PluginUpdateInfo, PluginUpdateCheck, UpdateVerdict, UpdateFileDiff,
} from './update-types';

/** 模型目录类型外置：本文件贴着 800 行门禁（D-49，为路由页的模型下拉腾位置） */
import type {
  CatalogRowView, BindableModelView, CatalogRefreshResponse, SyncRunView,
} from './catalog-types';
export type {
  CatalogRowView, BindableModelView, CatalogRefreshItem,
  CatalogRefreshResponse, SyncRunView,
} from './catalog-types';

/** 卸载结果类型外置（D-68）：账户处置增加分叉后字段翻倍，同样为了 800 行门禁 */
import type { PluginUninstallResult } from './uninstall-types';
export type { PluginUninstallResult } from './uninstall-types';

/** 预检结果（REQ-07：这些事实必须让人看过才能提交） */
export interface PluginInstallPreview {
  id: string;
  idValid: boolean;
  filename: string;
  bytes: number;
  /** 完整 sha256，不是截断值 —— 人要能整串核对 */
  sha256: string;
  providers: string[];
  hosts: string[];
  cdnHosts: string[];
  exportedNames: string[];
  warnings: string[];
  /** 多文件包：逐文件展示过的名字、体积与实测 sha256（D-38） */
  files: PluginPackageFileFact[];
  dependencyFiles: string[];
  missingDependencies: string[];
  unsupportedDependencies: string[];
  unreferencedDependencies: string[];
  exists: boolean;
  /** 目录在但清单坏了：仍可覆盖修复（REQ-22） */
  existingCorrupted: boolean;
  existingSha256: string | null;
  existingHosts: string[];
  existingProviders: string[];
  existingVersion: string | null;
  /** 覆盖时域名差异（REQ-18）：域名变化比哈希变化更该被人看一眼 */
  hostsAdded: string[];
  hostsRemoved: string[];
  canCommit: boolean;
  blockReason?: string;
  blockReasons: string[];
}

export interface PluginInstallResult {
  id: string;
  sha256: string;
  bytes: number;
  originalFilename: string;
  version: string;
  /** 本次一并落盘并钉进清单的依赖文件 */
  files: PluginPackageFileFact[];
  /**
   * 装完尚未启用。D-38 起「启用」会就地加载代码，无需重启；
   * 只有覆盖安装（codeStillLoaded=true）才真的只能靠重启换代码。
   */
  requiresRestart: true;
  nextAction: 'enable';
  overwritten: boolean;
  /** 覆盖等于撤销此前的执行授权（REQ-08） */
  revoked: boolean;
  /** 旧版代码仍在内存里，重启后才是新代码 */
  codeStillLoaded: boolean;
  accountDisabled: boolean;
  providers: string[];
  /** `inferred` = 本次从源码推断；`manual` = 人工填的 */
  providersSource: 'inferred' | 'manual';
  hosts: string[];
  message: string;
}



export interface PluginDisableResult {
  pluginId: string;
  enabled: boolean;
  accountDisabled: boolean;
  /** 运行时插件停用后代码仍在内存里，需重启才真正撤销 */
  requiresRestart?: boolean;
  note: string;
}

export interface RateLimitState {
  strategies: Array<{
    typeKey: string;
    strategy: string;
    windowSeconds: number;
    maxRequests: number;
    windowHuman: string;
  }>;
  skipped: Array<{ typeKey: string; reason: string }>;
  active: boolean;
}

/* ── 端点封装：把 path 拼装收在一处，页面不直接写 URL ── */

export const api = {
  /* 供应商 */
  listSuppliers: () => request<AccountRow[]>('/suppliers'),
  createSupplier: (body: Record<string, unknown>) =>
    request<AccountRow>('/suppliers', { method: 'POST', body }),
  patchSupplier: (id: string, body: Record<string, unknown>) =>
    request<AccountRow>(`/suppliers/${id}`, { method: 'PATCH', body }),
  enableSupplier: (id: string) => request<AccountRow>(`/suppliers/${id}/enable`, { method: 'POST' }),
  disableSupplier: (id: string) => request<AccountRow>(`/suppliers/${id}/disable`, { method: 'POST' }),
  deleteSupplier: (id: string) =>
    request<{ deleted: boolean; removedBindings: number }>(`/suppliers/${id}`, { method: 'DELETE' }),

  /* 上游 Key */
  listKeys: (accountPk: string) => request<AccountKeyView[]>(`/suppliers/${accountPk}/keys`),
  addKey: (accountPk: string, body: Record<string, unknown>) =>
    request<AccountKeyView>(`/suppliers/${accountPk}/keys`, { method: 'POST', body }),
  enableKey: (keyPk: string) => request<AccountKeyView[]>(`/keys/${keyPk}/enable`, { method: 'POST' }),
  disableKey: (keyPk: string) => request<AccountKeyView[]>(`/keys/${keyPk}/disable`, { method: 'POST' }),
  deleteKey: (keyPk: string) => request<{ deleted: boolean }>(`/keys/${keyPk}`, { method: 'DELETE' }),

  /* 别名与绑定 */
  listAliases: () => request<AliasRow[]>('/aliases'),
  createAlias: (body: Record<string, unknown>) => request<AliasRow>('/aliases', { method: 'POST', body }),
  deleteAlias: (alias: string) =>
    request<{ deleted: boolean; removedBindings: number }>(`/aliases/${encodeURIComponent(alias)}`, { method: 'DELETE' }),
  listBindings: (alias: string) =>
    request<BindingView[]>(`/aliases/${encodeURIComponent(alias)}/bindings`),
  addBinding: (alias: string, body: Record<string, unknown>) =>
    request<BindingView>(`/aliases/${encodeURIComponent(alias)}/bindings`, { method: 'POST', body }),
  reorderBindings: (alias: string, order: string[]) =>
    request<BindingView[]>(`/aliases/${encodeURIComponent(alias)}/bindings/reorder`, {
      method: 'POST',
      body: { order },
    }),
  deleteBinding: (bindingPk: string) =>
    request<{ deleted: boolean }>(`/bindings/${bindingPk}`, { method: 'DELETE' }),

  /* 客户端 Key */
  listClientKeys: () => request<ClientKeyView[]>('/client-keys'),
  createClientKey: (body: Record<string, unknown>) =>
    request<ClientKeyCreated>('/client-keys', { method: 'POST', body }),
  disableClientKey: (id: string) => request<ClientKeyView>(`/client-keys/${id}/disable`, { method: 'POST' }),
  enableClientKey: (id: string) => request<ClientKeyView>(`/client-keys/${id}/enable`, { method: 'POST' }),
  deleteClientKey: (id: string) => request<{ deleted: boolean }>(`/client-keys/${id}`, { method: 'DELETE' }),

  /* 供应商类型 */
  listProviderTypes: () => request<Array<Record<string, unknown>>>('/provider-types'),

  /* 日志与统计 */
  /**
   * 请求日志（分页）。
   *
   * 返回**信封**而不是裸数组（D-56）：分页要知道"共多少条"，
   * 否则界面只能说"本页 50 条"，使用者无法判断还有没有下一页、
   * 也看不出"筛完只剩 3 条"。
   */
  listLogs: (q?: Record<string, string | number | undefined>) =>
    request<LogsPage>('/logs', { query: q }),
  stats: (q?: Record<string, string | number | undefined>) =>
    request<StatsResponse>('/stats', { query: q }),

  /* 告警（GET /alerts 对非法日期会静默回退默认窗口，故前端自己先校验） */
  alerts: (q?: Record<string, string | number | undefined>) =>
    request<AlertsResponse>('/alerts', { query: q }),

  /* 配置迁移：dry-run 与 apply 是两个独立端点，不用布尔参数切换 */
  exportConfig: () => request<ExportBundle>('/config/export'),
  importDryRun: (bundle: ExportBundle) =>
    request<DryRunResult>('/config/import/dry-run', { method: 'POST', body: bundle }),
  importApply: (bundle: ExportBundle) =>
    request<ApplyResponse>('/config/import/apply', { method: 'POST', body: bundle }),

  /* 操作留痕 / 保留期 */
  /**
   * 操作留痕（D-67 起支持分页）。
   *
   * `meta.total` 是**全量条数**而不是本页条数：少了它前端只能靠
   * "本页是否满"猜有没有下一页，而最后一页恰好满时会多出一个空页。
   */
  operationTraces: (limit = 10, offset = 0) =>
    request<{
      data: OperationTrace[];
      meta?: { total: number; limit: number; offset: number; hasMore: boolean };
    }>('/operation-traces', { query: { limit, offset } }),
  retention: () => request<RetentionStatus>('/retention'),
  cleanupRetention: (days?: number) =>
    request<RetentionCleanup>('/retention/cleanup', {
      method: 'POST', query: { retentionDays: days },
    }),

  /* 模型目录 */
  catalog: (q?: Record<string, string | number | undefined>) =>
    request<{ data: CatalogRowView[]; mode: string }>('/model-catalog', { query: q }),
  /**
   * 某个账户**可绑定**的模型（FR-28：下线模型不出现）。
   *
   * 与 `catalog({ accountPk })` 的区别不只是过滤：`bindable=1` 走服务端的
   * `listBindableModels`，条件（账户 + status=active）写在 SQL 里，
   * 前端不需要自己再筛一遍。新建候选的下拉就吃这个。
   */
  bindableModels: (accountPk: string) =>
    request<{ data: BindableModelView[]; mode: string }>('/model-catalog', {
      query: { accountPk, bindable: '1' },
    }),
  refreshCatalog: (accountPk?: string) =>
    request<CatalogRefreshResponse>('/model-catalog/refresh', {
      method: 'POST', query: { accountPk },
    }),
  catalogSyncRuns: (limit = 20) =>
    request<{ data: SyncRunView[] }>('/model-catalog/sync-runs', { query: { limit } }),

  /* 插件：启用必须逐项确认清单声明的可读路径，缺一条服务端就拒绝 */
  plugins: () => request<PluginListResponse>('/plugins'),
  enablePlugin: (
    id: string,
    acknowledgedPaths: string[],
    /** 运行时插件必填：确认执行第三方代码（与路径授权是两种风险） */
    acknowledgedCode?: boolean,
  ) =>
    request<PluginEnableResult>(`/plugins/${encodeURIComponent(id)}/enable`, {
      method: 'POST',
      body: { acknowledgedPaths, ...(acknowledgedCode ? { acknowledgedCode: true } : {}) },
    }),
  disablePlugin: (id: string) =>
    request<PluginDisableResult>(`/plugins/${encodeURIComponent(id)}/disable`, { method: 'POST' }),

  /* 运行时插件登录（D-31）：凭据只在服务端，前端只看摘要 */
  pluginAuth: (id: string) =>
    request<PluginAuthState>(`/plugins/${encodeURIComponent(id)}/auth`),
  startPluginLogin: (id: string, body: { provider: string; methodIndex?: number; inputs?: Record<string, unknown>; slot?: string }) =>
    request<LoginSessionView>(`/plugins/${encodeURIComponent(id)}/auth/start`, {
      method: 'POST', body,
    }),
  pluginLoginSession: (id: string, sid: string) =>
    request<LoginSessionView>(
      `/plugins/${encodeURIComponent(id)}/auth/sessions/${encodeURIComponent(sid)}`,
    ),
  submitPluginLoginCode: (id: string, sid: string, code: string) =>
    request<LoginSessionView>(
      `/plugins/${encodeURIComponent(id)}/auth/sessions/${encodeURIComponent(sid)}/code`,
      { method: 'POST', body: { code } },
    ),
  /** slot 省略 = 清该通道全部账号（老语义）；传了 = 只登出这一个账号（D-37） */
  logoutPlugin: (id: string, provider?: string, slot?: string) =>
    request<{ pluginId: string; provider: string | null; cleared: number }>(
      `/plugins/${encodeURIComponent(id)}/auth`,
      { method: 'DELETE', query: { provider, slot } },
    ),

  /* 插件多账号（D-37）：账户与凭据一一对应，列表中绝不含 token */
  listPluginAccounts: (id: string) =>
    request<{ data: PluginAccountView[] }>(`/plugins/${encodeURIComponent(id)}/accounts`),
  createPluginAccount: (id: string, body: { name?: string; provider?: string }) =>
    request<{ data: PluginAccountView | null; slot: string; message: string }>(
      `/plugins/${encodeURIComponent(id)}/accounts`, { method: 'POST', body },
    ),
  setPluginAccountStatus: (id: string, accountPk: string, status: 'active' | 'disabled') =>
    request<PluginAccountView>(
      `/plugins/${encodeURIComponent(id)}/accounts/${encodeURIComponent(accountPk)}`,
      { method: 'PATCH', body: { status } },
    ),
  /**
   * 改账号名。名称是插件账户里**唯一**可自由编辑的字段 ——
   * 供应商页对插件账户只读（providerType / provider / slot 共同决定凭据指向），
   * 而名称只是个标签，不影响任何选路或凭据查找。
   */
  renamePluginAccount: (id: string, accountPk: string, name: string) =>
    request<PluginAccountView>(
      `/plugins/${encodeURIComponent(id)}/accounts/${encodeURIComponent(accountPk)}`,
      { method: 'PATCH', body: { name } },
    ),
  deletePluginAccount: (id: string, accountPk: string) =>
    request<{ deleted: boolean; removedBindings: number; credentialsCleared: number }>(
      `/plugins/${encodeURIComponent(id)}/accounts/${encodeURIComponent(accountPk)}`,
      { method: 'DELETE' },
    ),
  /** 查额度（D-46）。只读但会等一次上游请求，别拿它轮询 */
  pluginAccountUsage: (id: string, accountPk: string) =>
    request<PluginAccountActionResult>(
      `/plugins/${encodeURIComponent(id)}/accounts/${encodeURIComponent(accountPk)}/usage`,
    ),
  /** 手动签到（D-46）。必须 POST（会改上游状态）；失败不自动重试 */
  pluginAccountCheckin: (id: string, accountPk: string) =>
    request<PluginAccountActionResult>(
      `/plugins/${encodeURIComponent(id)}/accounts/${encodeURIComponent(accountPk)}/checkin`,
      { method: 'POST', body: {} },
    ),

  /* 限流策略 */
  rateLimit: () => request<RateLimitState>('/rate-limit'),
  reloadRateLimit: () => request<{ reloaded: number }>('/rate-limit/reload', { method: 'POST' }),

  /* 熔断：只列异常态。reset body 省略=全部，keyPk(/model)=单个 */
  circuits: () => request<CircuitsResponse>('/circuits'),
  resetCircuits: (body?: { keyPk?: string; model?: string }) =>
    request<CircuitResetResponse>('/circuits/reset', { method: 'POST', body: body ?? {} }),

  /**
   * 插件安装 / 卸载（REQ-01 ~ REQ-22）。
   *
   * ── 为什么上传走 base64 而不是 multipart ──
   * 本机边界（ADR-014）要求**所有管理面写操作**携带 `application/json`，
   * `multipart/form-data` 会被 403 `non_json_content_type` 挡下。
   * 代价是前端要持有这份 base64 再传一次（服务端因此不需要临时目录）：
   * 少一个可写路径，就少一个攻击面。
   */
  /**
   * 在线插件市场（D-36）。
   * 目录是 GET；取源码是 POST 但**不落盘** —— 拿到的 base64 要再走一次
   * `pluginInstallPreview`，让哈希/provider/域名由同一套预检逻辑算出来。
   */
  pluginMarketplace: (refresh = false) =>
    request<MarketplaceList>('/plugins/marketplace', {
      query: { refresh: refresh ? 1 : undefined },
    }),

  pluginMarketplaceFetch: (pkg: string) =>
    request<MarketplaceFetchResult>('/plugins/marketplace/fetch', {
      method: 'POST',
      body: { package: pkg },
    }),

  pluginInstallPreview: (body: {
    filename: string;
    contentBase64: string;
    /** 入口之外的同目录依赖（市场来源时由 fetch 带回） */
    files?: PluginPackageFile[];
  }) => request<PluginInstallPreview>('/plugins/install/preview', { method: 'POST', body }),

  pluginInstall: (body: {
    filename: string;
    contentBase64: string;
    id: string;
    /** 预检时算出的完整哈希；服务端会重算并比对，不一致即 400 且不写盘 */
    sha256: string;
    /** 依赖必须回传预检页展示过的 sha256，服务端逐文件重算比对 */
    files?: PluginPackageFile[];
    /** 人工纠正的 provider（逗号分隔也行，服务端会归一化） */
    providers?: string[];
    version?: string;
    /**
     * 安装来源（D-62）。只在市场来源时回传；服务端写进清单的 `origin`，
     * 日后更新检查据此定位上游。手装的文件不回传。
     */
    package?: string;
    channel?: 'npm' | 'github';
    npmVersion?: string;
    /** 覆盖已存在插件必须显式带上（等于确认撤销此前的执行授权） */
    overwrite?: boolean;
  }) => request<PluginInstallResult>('/plugins/install', { method: 'POST', body }),

  /**
   * 检查更新（D-62）。**只读**：不上报、不写盘、不改授权。
   *
   * POST 而不是 GET —— 它是一次主动探测（会真打上游），
   * 不该被当成可缓存的幂等资源。
   */
  pluginCheckUpdates: (ids?: string[]) =>
    request<PluginUpdateCheck>('/plugins/updates/check', {
      method: 'POST',
      body: { ...(ids && ids.length > 0 ? { ids } : {}), refresh: true },
    }),

  /** DELETE 走既有 request，它已带 `application/json`，满足本机边界 */
  /**
   * 卸载插件（D-68）。
   *
   * `removeAccounts` 默认 true —— 传 false 才保留账户（连带保留别名绑定）。
   * 显式传 `{ removeAccounts }` 而不是省略 body：本机边界要求写操作带
   * `application/json`，有 body 更直白，也让 curl 调试时看到的就是实际语义。
   */
  pluginUninstall: (id: string, removeAccounts = true) =>
    request<PluginUninstallResult>(`/plugins/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: { removeAccounts },
    }),
};
