/**
 * 运行时插件登录与账号的前端类型（D-31 / D-37）。
 *
 * 从 `client.ts` 拆出来有两个原因：① 那个文件贴着 800 行门禁；
 * ② 登录会话、凭据摘要、账号视图是同一组契约，散在两处会让
 * 「服务端加了 slot、前端类型忘了加」这类漂移无人察觉。
 *
 * 所有类型都**不含 token**：服务端只回摘要，明文凭据永不进浏览器。
 */
export interface PluginAuthMethod {
  index: number;
  label: string;
  type: string;
  prompts: Array<{
    type?: string;
    key?: string;
    message?: string;
    placeholder?: string;
    options?: Array<{ label: string; value: string }>;
  }>;
}

export interface PluginAuthMethodGroup {
  provider: string;
  methods: PluginAuthMethod[];
}

/** 凭据摘要。**不含 token** —— 这是该端点唯一的硬约束 */
export interface PluginCredentialSummary {
  pluginId: string;
  provider: string;
  /** 账号槽位（D-37）；`default` = 单账号时代的凭据 */
  slot: string;
  hasAccess: boolean;
  hasRefresh: boolean;
  expiresAt: string | null;
  /**
   * 静态时间点判定。`null` = 没有过期信息。
   * 注意：true 不代表不可用 —— 配合 canAutoRefresh 看。
   */
  expired: boolean | null;
  /** 库里有 refresh token（只是能力的一半，不能单凭它说"会自动续期"） */
  autoRenewable: boolean;
  /** 真能自动续期：有 refresh token 且该 provider 实现了 auth.refresh */
  canAutoRefresh: boolean;
  accountId: string | null;
  updatedAt: string;
}

export interface PluginAuthState {
  pluginId: string;
  loaded: boolean;
  loadError: string | null;
  declaredProviders: string[];
  methods: PluginAuthMethodGroup[];
  credentials: PluginCredentialSummary[];
}

export type LoginState = 'awaiting_input' | 'pending' | 'success' | 'failed' | 'expired';

/** 登录会话视图（轮询用） */
export interface LoginSessionView {
  sessionId: string;
  pluginId: string;
  provider: string;
  /** 本次登录写入哪个账号槽位；成功落库时由服务端读它 */
  slot: string;
  methodLabel: string;
  state: LoginState;
  url: string | null;
  instructions: string | null;
  prompts: PluginAuthMethod['prompts'];
  error: string | null;
  accountId: string | null;
  createdAt: string;
  updatedAt: string;
  ttlMs: number;
}

/** 一个插件账号 = 一条账户 + 一份 (plugin, provider, slot) 凭据 */
export interface PluginAccountView {
  accountPk: string;
  name: string;
  provider: string | null;
  slot: string;
  status: string;
  loggedIn: boolean;
  accountId: string | null;
  expired: boolean | null;
  /** 库里有 refresh token（只是能力的一半） */
  autoRenewable: boolean;
  /** 真能自动续期：有 refresh token 且该 provider 实现了 auth.refresh */
  canAutoRefresh: boolean;
  keyCount: number;
  /** 该账号的 provider 是否实现了签到钩子；false 时不显示签到按钮 */
  canCheckin: boolean;
}

/**
 * 账号级动作的结果（D-46：查额度 / 签到）。
 *
 * ── 为什么 `data` 是 `Record<string, unknown>` 而不是强类型 ──
 * 三家插件的额度形状完全不同（minimax 是套餐 + 积分窗口、
 * autoclaw 是总余额 + 命名钱包、workbuddy 是免费窗口 + 企业额度）。
 * 套一个统一类型只能做有损映射，而**丢掉的那部分恰好是使用者想看的细节**。
 *
 * 前端按"能识别就渲染，识别不了就原样展示"处理：
 * 认识 `plan` / `balance` / `windows` 就画好看的，不认识的插件至少
 * 能把 key-value 列出来，而不是显示"不支持"。
 */
export interface PluginAccountActionResult {
  pluginId: string;
  accountPk: string;
  provider: string;
  slot: string;
  ok: boolean;
  /** `ok` / `unsupported` / `not_logged_in` / `refresh_failed` / `plugin_not_loaded` / `hook_failed` */
  kind: string;
  /** 仅签到有：`claimed` / `already` / `ineligible` / `failed` */
  outcome?: string | null;
  data: Record<string, unknown> | null;
  message: string | null;
  latencyMs: number;
  refreshed: boolean;
}

export interface PluginEnableResult {
  pluginId: string;
  /** 代码是否真的在进程里（运行时插件没能就地加载时为 false） */
  enabled: boolean;
  /** 本次授权是否已记录（运行时插件专用） */
  acknowledged?: boolean;
  /** D-38 热加载结果（loaded / already_loaded / stale_code / …） */
  hotLoad?: string;
  /** 代码未加载（多为覆盖安装后旧代码驻留），需重启 */
  requiresRestart?: boolean;
  /** `create_account` = 已加载但零账号（D-43：启用不建账号），不能引导去登录 */
  nextAction?: 'login_required' | 'restart_required' | 'create_account';
  /** 可直接照抄的环境变量值，如 `RUNTIME_PLUGINS=autoclaw,foo` */
  requiredEnv?: string;
  note?: string;
  loginEndpoint?: string;
  createAccountEndpoint?: string;
  providers?: string[];
  accountPk: string;
  protocol: string;
  /** 插件声明的模型（读 `config()` 静态清单，不含外呼结果） */
  modelsAvailable: string[];
  /**
   * 模型目录是否已随启用建好（D-52）。
   *
   * `false` 表示插件声明了模型、但这份清单还没写进目录 —— 界面上
   * 「智能路由」的模型下拉会是空的。此时该提示"去模型目录点一次刷新"，
   * 而不是让人怀疑插件装坏了。声明式插件恒为 false（不走这条路径）。
   */
  catalogReady?: boolean;
  nextStep: string;
}

