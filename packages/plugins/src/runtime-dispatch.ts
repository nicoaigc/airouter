/**
 * 运行时插件的数据面投递（D-31）。
 *
 * ── 这个文件把三件事串成一步 ──
 *   1. 从持久层取凭据
 *   2. 过期就先用 refresh 续期（并把新三件套写回）
 *   3. 用插件交出的 fetch 发请求
 *
 * 分开做会有一个很难查的失效：调用方各自决定"什么时候该续期"，
 * 于是某条路径忘了续、拿着已过期的 access 去投递，得到 401，
 * 而 401 会被熔断记成 **auth 类失败、冻结 1 小时** ——
 * 一次本来只是"token 该刷新了"的正常情况，被放大成"这个 Key 坏了一小时"。
 *
 * ── 为什么不直接 import storage ──
 * `plugins` 不得依赖 `storage`（包边界门禁会拦，方向是
 * storage ← admin ← api，plugins 是旁支）。所以持久化能力以**端口**注入：
 * 类型与语义定义在这里，实现留给 api 层。这样这一层能脱离数据库直测。
 *
 * ── 为什么续期判断要留提前量 ──
 * 插件已经按自己的 skew 算过 `expires`（AutoClaw 用 JWT exp 减 5 分钟）。
 * 我们再加一层：**剩余寿命不足 60s 就续**。理由是投递本身要几秒到几十秒
 * （长上下文），卡着最后一秒续期会让这次请求正好落在过期之后。
 */
import {
  prepareRuntimeDispatcher, refreshRuntimeAuth, refreshFailureDetail, expiredCredentialReason,
} from './runtime-adapter';
import type { LoadedRuntimePlugin, RuntimeAuth } from './runtime';

/** 剩余寿命低于它就提前续期 */
export const REFRESH_AHEAD_MS = 60 * 1000;

/** 持久层里的一条凭据（与 storage 的 PluginCredential 同形，但不反向依赖） */
export interface StoredCredential {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  accountId: string | null;
  meta: Record<string, unknown> | null;
}

/**
 * 凭据持久化端口。
 *
 * `save` 的 `refreshToken` 传 `null` 表示"这次没拿到新的，保留旧的" ——
 * 插件续期常常不返回 refresh，清空会让下一次过期彻底无法续期。
 */
export interface CredentialStorePort {
  get(pluginId: string, provider: string): Promise<StoredCredential | null>;
  save(
    pluginId: string,
    provider: string,
    next: {
      accessToken: string;
      refreshToken: string | null;
      expiresAt: number | null;
      accountId: string | null;
      meta: Record<string, unknown> | null;
    },
  ): Promise<void>;
}

export interface PluginDispatchInput {
  store: CredentialStorePort;
  plugin: LoadedRuntimePlugin;
  pluginId: string;
  /** 插件的 provider id（`autoclaw` / `autoclaw-cn`） */
  provider: string;
  /** 时钟注入，供测试 */
  now?: () => number;
}

export type PluginDispatchResult =
  | {
      ok: true;
      /**
       * 已绑好凭据的 fetch。
       *
       * 暴露 fetch 而不是"一个 send 函数"：流式与非流式用的是不同的
       * 上游函数（`deliver` / `openStream`），共用一个 send 会强制
       * 二者之一走错路径。交出 fetch 让调用方自己选，而超时/重试/
       * 状态码处理仍在各自的上游函数里，不会因为插件而分裂。
       */
      fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
      /** 插件声明的 baseURL（数据面用它拼请求地址） */
      baseUrl: string | undefined;
    }
  | {
      ok: false;
      /**
       * 失败归类。必须是这三种之一而不是笼统的 `all_failed`：
       * "没登录"和"上游 500"对使用者的处置完全不同（去登录 / 等一会儿）。
       */
      kind: 'not_logged_in' | 'refresh_failed' | 'loader_failed';
      reason: string;
    };

export async function preparePluginDispatch(
  input: PluginDispatchInput,
): Promise<PluginDispatchResult> {
  const { store, plugin, pluginId, provider } = input;
  const now = input.now ?? Date.now;

  const cred = await store.get(pluginId, provider);
  if (!cred) {
    return {
      ok: false,
      kind: 'not_logged_in',
      reason:
        `plugin "${pluginId}" has no credential for provider "${provider}"; ` +
        'run the login flow in the admin console first',
    };
  }

  let auth: RuntimeAuth = toRuntimeAuth(cred);
  /**
   * 用归一化后的值判过期（D-50）。
   *
   * 不能直接读 `cred.expiresAt`：端口是抽象，换实现就可能带出 0
   * （见 `normalizeExpires` 的注释）。而 `0 - now() < REFRESH_AHEAD_MS`
   * 恒成立 —— 结果不只是"误判过期"，还会**每次请求都去调一次 refresh**，
   * 把本可以安静工作的会话型凭据拖进无谓的重试。
   */
  const expires = normalizeExpires(cred.expiresAt);
  const needsRefresh = expires !== null && expires - now() < REFRESH_AHEAD_MS;

  if (needsRefresh) {
    let refreshError: unknown;
    const refreshed = await refreshRuntimeAuth(plugin, auth, provider)
      .catch((err: unknown) => { refreshError = err; return undefined; });
    if (refreshed) {
      auth = refreshed;
      /**
       * 落库必须在投递**之前**。
       *
       * 若先投递再落库，一次成功但进程崩在中间就会让新 refresh 丢失，
       * 而旧 refresh 已被上游作废 —— 只能重新登录。
       * 顺序换来的是"最多丢一次续期的收益"，而不是"丢掉登录态"。
       */
      await store.save(pluginId, provider, {
        accessToken: String(auth.access ?? ''),
        refreshToken: (auth.refresh as string | undefined) ?? null,
        expiresAt: typeof auth.expires === 'number' ? auth.expires : null,
        accountId: (auth.accountId as string | undefined) ?? cred.accountId,
        meta: cred.meta,
      });
    } else if (expires !== null && expires <= now()) {
      /**
       * 已过期且插件没提供 refresh（或 refresh 返回空）。
       *
       * 此时**不要**拿过期 token 去撞上游 —— 那只会得到一个 401，
       * 然后被熔断当成鉴权失败冻结一小时。
       */
      return {
        ok: false,
        kind: 'refresh_failed',
        reason: expiredCredentialReason(
          provider, expires, refreshError === undefined ? undefined : refreshFailureDetail(refreshError),
        ),
      };
    }
  }

  /**
   * `getAuth` 返回**这次投递的凭据**，而不是重新查库。
   *
   * 插件在 loader 里把 access 封进 fetch 闭包；这里再查一次库可能拿到
   * 别处刚轮换后的新值，与插件刚用 refresh 换来的不一致。
   * 以内存里这一份为准，库里那份只是持久化副本。
   */
  /**
   * 按 provider 取实例（D-31）。一个插件包内不同 provider 是两个工厂，
   * 用第一个实例的 loader 去投递另一个 provider 的请求，会把请求发到
   * 错误的 host（国际版 vs 国内版），症状是"token 无效"。
   */
  const prepared = await prepareRuntimeDispatcher({
    plugin,
    provider,
    getAuth: async () => auth,
  });
  if (!prepared.ok) {
    return { ok: false, kind: 'loader_failed', reason: prepared.reason };
  }

  return {
    ok: true,
    fetch: prepared.dispatcher.fetch,
    baseUrl: prepared.dispatcher.baseUrl,
  };
}

/**
 * 归一化过期时刻（D-50）。与 `@airouter/storage` 的同名函数保持**同一判据**。
 *
 * ── 为什么在 plugins 包里再写一份，而不是从 storage import ──
 * 依赖方向不允许：本包的 dependencies 只有 contracts 与 zod。
 * 为了一个 12 行的纯函数破掉分层、让 plugins 反向依赖 storage，
 * 代价远大于收益（那会把"插件运行时"和"数据库"焊在一起，
 * 将来想在 CLI 或测试里单独用插件运行时就得拖上 drizzle）。
 *
 * ── 那份判据是什么 ──
 * 社区插件用 `expires: 0` 表示"没有固定过期时间"（catpaw 三种登录方式、
 * loomy 手动粘贴分支都是）。若当成时间戳，它就是 1970-01-01，
 * **恒早于 now** —— 于是刚登录成功就被判"已过期"。
 * 早于 2000 年的一律视为无效：真实 token 不可能在 2000 年前过期，
 * 这个下界足够宽松，不会误伤合法值。
 *
 * ⚠️ 两处判据必须一起改。已在 `plugin-credential-repo.test.ts` 与
 * `runtime-dispatch.test.ts` 各自钉住（两边同一组边界值）。
 */
const EPOCH_FLOOR_MS = Date.UTC(2000, 0, 1);

export function normalizeExpires(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < EPOCH_FLOOR_MS) return null;
  return value;
}

/**
 * 凭据 → 插件期望的 auth 形状。
 *
 * ── 为什么不能一律传 `'oauth'`（D-58）──
 * 插件在 loader / usage 里会用 `type` 做守卫，两套生态的判据**方向相反**：
 *
 *   · OAuth 系：`if (auth?.type !== "oauth" || !auth.access) return {}`
 *   · API-key 系：`if (auth?.type !== "api" || !auth.key) return {}`
 *
 * 早先这里硬写 `'oauth'`，对 API-key 系插件就等于宣告"没登录" ——
 * 而错误信息只会说"没有 fetch 可用"（或额度返回空对象），指不到真正原因。
 *
 * ── `authType` 从哪来，为什么不能现场推 ──
 * 由登录落库时写进 meta（`plugin-login-routes.ts` 按"回来的是 `key`
 * 还是 `access`"判定）。不在这里"看 token 长得像不像 JWT"来猜：
 * 短期 OAuth token 也是 JWT，猜错会让 6 个本来正常的插件集体失效。
 *
 * 缺省回落 `'oauth'`：存量凭据行与 OAuth 系插件的默认行为都不变。
 *
 * `key` 与 `access` **同时**提供：`key` 是 magpie 对 API-key 的字段名，
 * 只认 `access` 的插件不会因为多一个字段而受影响，反之亦然。
 */
export function toRuntimeAuth(cred: StoredCredential): RuntimeAuth {
  const expires = normalizeExpires(cred.expiresAt);
  const meta = cred.meta ?? {};
  /**
   * 显式字段必须**写在摊平 meta 之后**。
   *
   * 反过来（先写 type/access 再 `...meta`）会让 meta 里的同名键覆盖它们 ——
   * 库里存过空串（历史数据、或插件返回空字符串）时，归一侧算出的值会被
   * 顶掉，于是**所有**同族插件在 loader 的守卫处当场判成未登录。
   * 这类"多一个空字段导致全体失效"的错最难查，因为凭据本身完全正常。
   */
  return {
    ...meta,
    type: meta.authType === 'api' ? 'api' : 'oauth',
    access: cred.accessToken,
    /* API-key 系插件的守卫是 `auth.key`；两个都放，谁认哪个都能用 */
    key: cred.accessToken,
    ...(cred.refreshToken ? { refresh: cred.refreshToken } : {}),
    /** 没有过期信息就**不传** —— 传 0 等于告诉插件"1970 年就过期了" */
    ...(expires !== null ? { expires } : {}),
    ...(cred.accountId ? { accountId: cred.accountId } : {}),
  };
}

/**
 * 这些 kind **不能记进熔断**。
 *
 * 它们表达的是"插件侧还没准备好"（没登录 / token 过期没续上 / 插件没加载），
 * 而不是"这个上游 Key 坏了"。记进熔断会按 auth 类冻结 1 小时，
 * 于是使用者登录完之后仍要等一小时才恢复 —— 而重启进程能立刻好，
 * 排查时完全对不上因果。
 *
 * 放在这里而不是 api 层：这是**运行时插件的语义**，四条数据面路径都要用，
 * 定义在 api 里会让别的入口（将来的批处理、CLI）自己再写一份。
 */
export const PLUGIN_LOCAL_FAILURE_KINDS = new Set([
  'not_logged_in',
  'refresh_failed',
  'loader_failed',
  'plugin_not_loaded',
]);

export function isPluginLocalFailure(kind: string): boolean {
  return PLUGIN_LOCAL_FAILURE_KINDS.has(kind);
}
