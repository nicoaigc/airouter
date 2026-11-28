/**
 * 运行时插件的登录会话（D-31）。
 *
 * ── 为什么必须有这层，不能"点一下就同步登录完" ──
 * magpie 插件的 `authorize(inputs)` 只做**发码**，真正换 token 在它返回的
 * `callback(code)` 里。两种登录方式的实际形态完全不同：
 *
 *   手机验证码：authorize 发短信 → 前端收码 → callback(code) 换 token
 *   浏览器 OAuth：authorize 起一个**本地 HTTP 服务**监听回调，
 *                 callback() 自身**阻塞等待**用户在浏览器里完成授权
 *
 * 后者一次要等几分钟。所以会话必须是"可轮询的状态"，不能是一个同步响应。
 *
 * ── 为什么会话只能在内存里，不能落库 ──
 * 插件的 `callback` 是一个**闭包**，里面握着：
 *  - 本地 OAuth 服务（`http.Server` 实例与监听端口）
 *  - 防 CSRF 的 `state`、滑块 receipt
 *  - 等待者的 Promise 队列
 *
 * 这些都无法序列化。落库再读出来只会得到一个没有回调的壳，
 * 表现为"登录卡住直到超时"。进程重启 = 重新登录一次，这是可以接受的
 * 代价（一次登录管很久），而"看起来能恢复、实际永远等不到"不行。
 *
 * ── 为什么要防重复 callback ──
 * 前端轮询 + 用户手抖会轻易产生两次提交。而验证码和 OAuth code 都是
 * **一次性**的：第二次必然失败，且如果失败被记进会话状态，会把一次
 * 成功的登录覆盖成失败。所以终态之后任何再次提交都返回既有结果，
 * 不再触发插件。
 */
import type { LoadedRuntimePlugin, RuntimeAuth } from './runtime';

/** 登录方式（插件 `auth.methods[]` 的最小可用形状） */
export interface LoginMethod {
  type?: string;
  label?: string;
  /**
   * 需要用户先填的字段。
   *
   * 原样透传给前端：`type`（text / select / password）、`validate`（插件自带校验）、
   * 选项列表都只有插件知道。我们不复刻这套规则 —— 复刻就会漂移，
   * 而漂移的后果是"前端放过了，插件拒绝"，报错还落在插件里。
   */
  prompts?: Array<{
    type?: string;
    key?: string;
    message?: string;
    placeholder?: string;
    options?: Array<{ label: string; value: string }>;
    validate?: (v: unknown) => string | undefined;
  }>;
}

/** `authorize()` 的返回：要么直接成功，要么给出待办 */
export interface AuthorizeResult {
  /** 需要用户在浏览器打开的地址（手机验证码流程为空串） */
  url?: string;
  /** 给用户看的指示（"验证码已发送到 138****8000"） */
  instructions?: string;
  /**
   * `code` = 等用户输入验证码后调 callback(code)
   * `auto` = callback 自己会阻塞等待浏览器回调，调用方无需传参
   */
  method?: 'code' | 'auto';
  callback?: (code?: string) => Promise<unknown>;
  type?: 'success' | 'failed';
  [k: string]: unknown;
}

export type LoginState =
  | 'awaiting_input'
  | 'pending'
  | 'success'
  | 'failed'
  | 'expired';

export interface LoginSessionView {
  sessionId: string;
  pluginId: string;
  provider: string;
  /** 本次登录要写入哪个凭据槽位（D-37），成功落库时由调用方读取 */
  slot: string;
  methodLabel: string;
  state: LoginState;
  /** 需要用户打开的地址（auto 型才有） */
  url: string | null;
  instructions: string | null;
  /** 需要前端收集的字段（`code` 型必填） */
  prompts: LoginMethod['prompts'];
  /** 失败原因。**插件原文**，不改写 —— 改写会丢掉 "请输入 11 位手机号" 这类可操作信息 */
  error: string | null;
  /** 成功后的展示名（手机号打码 / 邮箱） */
  accountId: string | null;
  createdAt: string;
  updatedAt: string;
  /** 会话有效期（毫秒），前端据此决定何时停止轮询 */
  ttlMs: number;
}

interface SessionRecord {
  sessionId: string;
  pluginId: string;
  provider: string;
  /** 本次登录要写入哪个凭据槽位（D-37），成功落库时由调用方读取 */
  slot: string;
  methodLabel: string;
  /**
   * 登录方式的类型（`oauth` / `api`），**不是**结果状态。
   *
   * 这两个词在这套插件里极易混淆，记一处就够：
   *   · `method.type`      = 登录方式：`oauth`（浏览器/桌面端换 token）
   *                         还是 `api`（粘贴 API key / 长期 JWT）
   *   · `AuthorizeResult.type` = 结果状态：`success` / `failed`
   *
   * 凭据归一时要用的是**前者**：插件在 `loader()` / `usage()` 里判
   * `auth.type === 'api'`，判的正是这个。拿结果状态去顶，
   * 会得到"登录成功但一查额度就是空"的错位。
   */
  methodType: string | undefined;
  state: LoginState;
  url: string | null;
  instructions: string | null;
  prompts: LoginMethod['prompts'];
  error: string | null;
  accountId: string | null;
  createdAt: number;
  updatedAt: number;
  /** 插件交出的回调；`awaiting_input` 之后才有 */
  callback: ((code?: string) => Promise<unknown>) | null;
  /** 已取得的凭据（成功时填入），交给调用方落库 */
  auth: RuntimeAuth | null;
}

export interface LoginSessionOptions {
  /**
   * 会话存活时间。
   *
   * 默认 10 分钟：浏览器 OAuth 从打开页面、登录、可能还要过滑块到回跳，
   * 3 分钟太紧（实测中过一次滑块就把 5 分钟的窗口用掉了）；
   * 而放太久会让"很久以前点了登录"的会话在后台一直挂着。
   */
  ttlMs?: number;
  /** 定时清理间隔，默认 60s */
  sweepIntervalMs?: number;
  /** 时钟注入，供测试 */
  now?: () => number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_MS = 60 * 1000;

/**
 * 单账号时代的凭据槽位名（D-37）。
 * 登录会话只负责**透传**这个标识，不解释它 —— 槽位的存储语义在 storage 层。
 */
export const DEFAULT_PLUGIN_CREDENTIAL_SLOT = 'default';

export class LoginSessionManager {
  private sessions = new Map<string, SessionRecord>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: LoginSessionOptions = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? Date.now;
    /**
     * 清理定时器必须 `unref()`。
     *
     * 不加的话这个 setInterval 会**阻止进程退出** —— 测试里表现为
     * "所有用例跑完了但 vitest 不结束"，排查时只会去怀疑某个未关闭的连接。
     */
    const sweep = opts.sweepIntervalMs ?? DEFAULT_SWEEP_MS;
    this.timer = setInterval(() => this.sweep(), sweep);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  /**
   * 插件可用的登录方式。`provider` 不匹配时返回空数组。
   *
   * ── 必须走 `perProvider` 而不是 `instance.auth` ──
   * 一个插件包可以为每个 provider 导出一个**独立工厂**，各自带不同的
   * 登录方式（AutoClaw：国际版网页 OAuth / 国内版手机验证码）。
   * 只看 `instance.auth`（= 第一个工厂）会让另一个 provider 永远返回空数组，
   * 表现为"这个 provider 不支持登录"，而真实原因是它没被初始化。
   */
  static methodsOf(plugin: LoadedRuntimePlugin, provider: string): LoginMethod[] {
    const inst = plugin.perProvider.get(provider) ?? null;
    if (!inst) return [];
    const auth = inst.auth;
    if (!auth) return [];
    /**
     * 再核一次 provider 名字：工厂可能自称别的 provider（插件内部写错），
     * 那种情况下把它当成"这个 provider 没有登录方式"，而不是拿它的
     * 登录方式去登另一个通道 —— 后者会把凭据存到错误的名下。
     */
    const declared = auth.provider;
    const matched = Array.isArray(declared)
      ? declared.includes(provider)
      : declared === provider;
    if (!matched) return [];
    return (auth.methods ?? []) as LoginMethod[];
  }

  /**
   * 发起登录。
   *
   * `authorize` 抛错是**正常路径**（插件用 throw 表达"手机号格式不对"），
   * 所以这里把它转成 `{ok:false, reason}` 而不是让异常冒到路由层 ——
   * 冒出去会被全局错误处理器当成 500 "internal error"，
   * 而真实原因（"请输入 11 位手机号"）完全丢失。
   */
  async start(
    plugin: LoadedRuntimePlugin,
    provider: string,
    methodIndex: number,
    inputs: Record<string, unknown>,
    slot: string = DEFAULT_PLUGIN_CREDENTIAL_SLOT,
  ): Promise<{ ok: true; view: LoginSessionView } | { ok: false; reason: string }> {
    const methods = LoginSessionManager.methodsOf(plugin, provider);
    const method = methods[methodIndex];
    if (!method) {
      return {
        ok: false,
        reason: `login method #${methodIndex} not available for provider "${provider}" (have ${methods.length})`,
      };
    }

    const authorize = (method as { authorize?: (i: Record<string, unknown>) => Promise<AuthorizeResult> })
      .authorize;
    if (typeof authorize !== 'function') {
      return { ok: false, reason: 'login method exposes no authorize()' };
    }

    let produced: AuthorizeResult;
    try {
      produced = await authorize(inputs);
    } catch (err) {
      /* 插件用 throw 表达输入错误 —— 原文回传，不改写 */
      return { ok: false, reason: (err as Error).message };
    }

    const sessionId = randomId();
    const t = this.now();
    const rec: SessionRecord = {
      sessionId,
      pluginId: plugin.id,
      provider,
      slot,
      methodLabel: method.label ?? `method #${methodIndex}`,
      methodType: typeof method.type === 'string' ? method.type : undefined,
      /**
       * 初始状态看 `method`：
       *  - `code`  → 等用户填验证码
       *  - `auto`  → 等浏览器回调（callback 自己阻塞）
       *  - 都没有（authorize 直接 success）→ 视为已完成
       */
      state: produced.method === 'code' ? 'awaiting_input' : 'pending',
      url: produced.url || null,
      instructions: produced.instructions ?? null,
      prompts: method.prompts ?? [],
      error: null,
      accountId: null,
      createdAt: t,
      updatedAt: t,
      callback: typeof produced.callback === 'function' ? produced.callback : null,
      auth: null,
    };

    /**
     * `authorize` 直接返回 success（少数插件会这样）。
     * 此时不该产生一个"永远 pending"的会话 —— 那会让前端一直转圈。
     */
    if (produced.type === 'success') {
      rec.auth = produced as unknown as RuntimeAuth;
      rec.state = 'success';
      rec.accountId = pickAccountId(produced);
    } else if (produced.type === 'failed') {
      rec.state = 'failed';
      rec.error = String((produced as { error?: unknown }).error ?? 'login failed');
    }

    this.sessions.set(sessionId, rec);

    /**
     * `auto` 型：立刻在后台跑 callback，不等它完成。
     *
     * **绝不能 await** —— 它要等用户在浏览器里操作，可能是几分钟。
     * 用 `void` 明确 fire-and-forget，并把异常收进会话状态。
     */
    if (rec.state === 'pending' && rec.callback) {
      void this.runCallback(rec, undefined);
    }

    return { ok: true, view: toView(rec, this.ttlMs) };
  }

  /**
   * 提交验证码（`code` 型）。
   *
   * 终态会话直接返回既有视图：重复提交不能把 success 覆盖成 failed。
   */
  async submitCode(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; view: LoginSessionView } | { ok: false; reason: string; view?: LoginSessionView }> {
    const rec = this.sessions.get(sessionId);
    if (!rec) return { ok: false, reason: 'session_not_found' };

    if (rec.state === 'success' || rec.state === 'failed' || rec.state === 'expired') {
      return { ok: true, view: toView(rec, this.ttlMs) };
    }
    if (rec.state === 'pending') {
      /**
       * 已在等（可能是 OAuth 型被误调用，也可能是用户连点了两次）。
       * 返回现状而不是报错 —— 前端轮询本就会重复打到这条路径。
       */
      return { ok: true, view: toView(rec, this.ttlMs) };
    }
    if (!rec.callback) {
      return { ok: false, reason: 'session_has_no_callback', view: toView(rec, this.ttlMs) };
    }

    rec.state = 'pending';
    rec.updatedAt = this.now();
    const done = await this.runCallback(rec, code);
    return done
      ? { ok: true, view: toView(rec, this.ttlMs) }
      : { ok: false, reason: rec.error ?? 'callback_failed', view: toView(rec, this.ttlMs) };
  }

  /** 查询会话（前端轮询） */
  get(sessionId: string): LoginSessionView | null {
    const rec = this.sessions.get(sessionId);
    if (!rec) return null;
    this.expireIfStale(rec);
    return toView(rec, this.ttlMs);
  }

  /**
   * 取出并清空成功会话里的凭据。
   *
   * 单独一个方法而不是让路由自己读 `auth`：凭据只应被取用一次，
   * 取完即从会话里抹掉，避免它在内存里比需要的活得更久。
   *
   * 返回前把 `methodType` 并进 `auth`（D-58）：落库方需要知道"这次登录
   * 走的是 `oauth` 还是 `api` 方式"，那是唯一可靠的鉴权类型来源 ——
   * 插件返回的 `type` 是结果状态（恒为 `'success'`），token 长相也不能判
   * （autoclaw 的 OAuth token 同样是 JWT）。并进去而不是改方法签名，
   * 是为了让既有调用点与测试替身一行不用改。
   */
  consumeAuth(sessionId: string): RuntimeAuth | null {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.state !== 'success' || !rec.auth) return null;
    const auth = rec.auth;
    rec.auth = null;
    return rec.methodType ? { ...auth, methodType: rec.methodType } : auth;
  }

  discard(sessionId: string): boolean {
    return this.sessions.delete(sessionId);
  }

  /**
   * 清掉某插件的全部挂起会话，返回清掉的条数。
   *
   * ── 为什么卸载时必须调 ──
   * 卸载后插件的 `plugin_credentials` 已被删（Q-3），但一个还在
   * `pending` 的会话仍握着插件的 `callback` 闭包。前端还在轮询它，
   * 用户可能刚好在那一刻完成浏览器授权 —— 于是凭据被**重新写回**
   * 一个已经卸载的插件名下，表现为"卸载了却出现了登录成功的账号"。
   *
   * 清掉会话后前端会拿到 404，得到的是"会话已过期，请重新发起登录"，
   * 与真实情况（插件已被卸载）在方向上一致。
   */
  discardByPlugin(pluginId: string): number {
    let n = 0;
    for (const [id, rec] of this.sessions) {
      if (rec.pluginId !== pluginId) continue;
      this.sessions.delete(id);
      n += 1;
    }
    return n;
  }

  /** 供测试与排障：当前会话数 */
  size(): number {
    return this.sessions.size;
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sessions.clear();
  }

  /**
   * 执行插件回调并落状态。
   *
   * 返回 `true` 表示终态成功，`false` 表示失败（`rec.error` 已填）。
   */
  private async runCallback(rec: SessionRecord, code: string | undefined): Promise<boolean> {
    if (!rec.callback) {
      rec.state = 'failed';
      rec.error = 'session_has_no_callback';
      return false;
    }
    try {
      /* `auto` 型不传参；`code` 型传验证码。插件签名兼容两种 */
      const res = await rec.callback(code);
      const outcome = (res ?? {}) as { type?: string; error?: unknown } & Record<string, unknown>;

      /**
       * 插件返回 `{type:'failed'}` 而不是 throw —— 这也是正常路径，
       * 必须当失败处理。当成成功会让前端显示"已登录"但实际没有 token，
       * 而后续请求全部 401，原因完全对不上。
       */
      if (outcome.type === 'failed') {
        rec.state = 'failed';
        rec.error = String(outcome.error ?? 'login failed');
        rec.updatedAt = this.now();
        return false;
      }

      rec.auth = outcome as unknown as RuntimeAuth;
      rec.state = 'success';
      rec.accountId = pickAccountId(outcome);
      rec.error = null;
      rec.updatedAt = this.now();
      return true;
    } catch (err) {
      /**
       * 超时、滑块失败、网络错误都走这里。
       * 保留原文：插件的错误消息通常包含可操作的信息
       * （"等待超时（5 分钟）— 请重试登录"）。
       */
      rec.state = 'failed';
      rec.error = (err as Error).message;
      rec.updatedAt = this.now();
      return false;
    } finally {
      /* 回调已用掉，闭包里的服务器与等待者可以释放 */
      rec.callback = null;
    }
  }

  private expireIfStale(rec: SessionRecord): void {
    if (rec.state === 'success' || rec.state === 'failed') return;
    if (this.now() - rec.createdAt <= this.ttlMs) return;
    rec.state = 'expired';
    rec.error = 'login session expired; start again';
    rec.callback = null;
    rec.updatedAt = this.now();
  }

  private sweep(): void {
    const t = this.now();
    for (const [id, rec] of this.sessions) {
      this.expireIfStale(rec);
      /**
       * 终态会话保留一个 TTL 再删，让前端最后一次轮询还能读到结果。
       * 立刻删会让"刚好在回调完成那一秒轮询"的客户端拿到 404，
       * 表现为"登录成功了但界面报会话不存在"。
       */
      if (rec.state !== 'success' && rec.state !== 'failed' && rec.state !== 'expired') continue;
      if (t - rec.updatedAt > this.ttlMs) this.sessions.delete(id);
    }
  }
}

export function createLoginSessionManager(opts: LoginSessionOptions = {}): LoginSessionManager {
  return new LoginSessionManager(opts);
}

/**
 * 从插件返回对象里挑展示名。
 *
 * 插件用的字段名不统一（`accountId` / `email` / `account_id`），
 * 这里按优先级取第一个非空串。取不到就返回 null 而不是编一个 ——
 * 编出来的名字会让人以为登录到了某个具体账号。
 */
function pickAccountId(o: Record<string, unknown>): string | null {
  for (const k of ['accountId', 'email', 'account_id', 'uid']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return null;
}

function toView(rec: SessionRecord, ttlMs: number): LoginSessionView {
  return {
    sessionId: rec.sessionId,
    pluginId: rec.pluginId,
    provider: rec.provider,
    slot: rec.slot,
    methodLabel: rec.methodLabel,
    state: rec.state,
    url: rec.url,
    instructions: rec.instructions,
    prompts: rec.prompts,
    error: rec.error,
    accountId: rec.accountId,
    createdAt: new Date(rec.createdAt).toISOString(),
    updatedAt: new Date(rec.updatedAt).toISOString(),
    ttlMs,
  };
}

function randomId(): string {
  /* 不引 uuid 依赖：会话 id 只在进程内使用，随机 16 字节足够避免碰撞 */
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
