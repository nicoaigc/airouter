/**
 * 插件账号的额度查询与签到（D-46）。
 *
 * ── 为什么单独一个文件 ──
 * 投递路径（`runtime-dispatch.ts`）只关心"给我一个绑好 token 的 fetch"。
 * 而额度/签到是**账号级动作**：不进请求热路径、不参与选路、失败也不该
 * 记进熔断。把它塞进 dispatch 会让那条被四条数据路径共用的核心函数
 * 多出一堆与投递无关的分支。
 *
 * ── 两个动作的副作用等级不同，必须分开表达 ──
 * | 动作 | 副作用 | 能否自动重试 |
 * |---|---|---|
 * | `usage` | 只读网络请求。少数插件会顺带补签（autoclaw 的 `signinOnUsage`，默认关） | 可以 |
 * | `checkin` | **会改上游状态**（领取当日积分），不可重复执行 | 不能 |
 *
 * 这个区别决定了两者的错误处理：`checkin` 失败后**不能**盲目重试 ——
 * 上游可能已经受理，重试会报"今日已领"，而使用者看到的是"签到失败"。
 *
 * ── 凭据从哪来 ──
 * 与投递同一套：`store.get(pluginId, provider)` 按 `(plugin, provider, slot)`
 * 取，`slot` 由调用方在工厂处绑进闭包（D-37）。不复用
 * `preparePluginDispatch`，因为它会顺带 `prepareRuntimeDispatcher` 造 fetch，
 * 而查额度不需要 fetch，多造一个是白花。
 */

import type { LoadedRuntimePlugin, RuntimeAuth } from './runtime';
import {
  refreshRuntimeAuth, refreshFailureDetail, expiredCredentialReason,
} from './runtime-adapter';
import type { CredentialStorePort } from './runtime-dispatch';
import { toRuntimeAuth, normalizeExpires } from './runtime-dispatch';

/** 剩余寿命低于它就提前续期。与投递同值，避免两处漂移 */
const REFRESH_AHEAD_MS = 60_000;

/**
 * 账号动作的结果。
 *
 * 用 `kind` 而不是抛异常：额度查不到是**正常业务事件**（token 过期、
 * 上游抖动、插件没这个钩子），抛异常会让每个调用点都写一遍 try/catch，
 * 而漏写的表现是 500 —— 使用者看到"服务器错误"，实际只是没登录。
 */
export type PluginAccountActionKind =
  /** 拿到结果 */
  | 'ok'
  /** 这个插件没有该钩子（magpie 插件不强制实现） */
  | 'unsupported'
  /** 没有凭据 / 凭据不是 oauth */
  | 'not_logged_in'
  /** 凭据过期且续期失败 */
  | 'refresh_failed'
  /** 插件代码没进进程 */
  | 'plugin_not_loaded'
  /** 钩子抛异常 / 返回了 error */
  | 'hook_failed';

export interface PluginAccountActionResult {
  ok: boolean;
  kind: PluginAccountActionKind;
  /** 插件返回的原始对象（不含 token）；`ok=false` 时可能带 `message` */
  data: Record<string, unknown> | null;
  /** 给人看的原因，**绝不含 token** */
  message: string | null;
  latencyMs: number;
  /**
   * 本次是否续期过 token。
   *
   * 单独回给调用方是为了排查"点了查额度，结果登出了"这类事故 ——
   * 那通常意味着续期写回失败。
   */
  refreshed: boolean;
}

export interface PluginAccountActionInput {
  plugin: LoadedRuntimePlugin;
  pluginId: string;
  provider: string;
  store: CredentialStorePort;
  now?: () => number;
  /**
   * `checkin` 传 true 时，钩子不存在就不是"暂不支持"而是**能力缺失** ——
   * 调用方据此给出不同的话（"这个插件没有签到"vs"这个插件没有额度查询"）。
   * 两者都是 `unsupported`，由 API 层按动作区分文案。
   */
}

/**
 * 取凭据，必要时续期。
 *
 * ── 为什么续期逻辑要在这里再写一遍（不复用 preparePluginDispatch）──
 * 那段逻辑与"造 fetch"绑在一起，而查额度不需要 fetch。抽公共部分会让
 * dispatch 那条高流量路径多一层间接；这里只有二十行，且**语义必须与
 * 投递一致**（同样的 REFRESH_AHEAD_MS、同样的写回顺序）。
 * 两处一致性由测试守住：`plugin-account-usage.test.ts` 断言"快过期时会续期并落库"。
 */
async function credentialFor(
  input: PluginAccountActionInput,
  provider: string,
): Promise<
  | { ok: true; auth: RuntimeAuth; refreshed: boolean }
  | { ok: false; kind: 'not_logged_in' | 'refresh_failed'; message: string }
> {
  const now = input.now ?? Date.now;
  const cred = await input.store.get(input.pluginId, provider);
  if (!cred) {
    return {
      ok: false,
      kind: 'not_logged_in',
      message: `this account has no credential for provider "${provider}"; run the login flow first`,
    };
  }

  let auth: RuntimeAuth = toRuntimeAuth(cred);
  /** 归一化后再判（D-50）：`expires: 0` 是"无过期时间"的哨兵值，不是 1970 年 */
  const expires = normalizeExpires(cred.expiresAt);
  const needsRefresh = expires !== null && expires - now() < REFRESH_AHEAD_MS;
  let refreshed = false;

  if (needsRefresh) {
    let refreshError: unknown;
    const next = await refreshRuntimeAuth(input.plugin, auth, provider)
      .catch((err: unknown) => { refreshError = err; return undefined; });
    if (next) {
      auth = next;
      refreshed = true;
      /**
       * 先落库再调钩子 —— 与投递同一顺序。
       *
       * 若先调再落库，一次成功但进程崩在中间就会丢新 refresh，
       * 而旧 refresh 已被上游作废，只能重新登录。
       */
      await input.store.save(input.pluginId, provider, {
        accessToken: String(auth.access ?? ''),
        refreshToken: (auth.refresh as string | undefined) ?? null,
        expiresAt: typeof auth.expires === 'number' ? auth.expires : null,
        accountId: (auth.accountId as string | undefined) ?? cred.accountId,
        meta: cred.meta,
      });
    } else if (expires !== null && expires <= now()) {
      return {
        ok: false,
        kind: 'refresh_failed',
        message: expiredCredentialReason(
          provider, expires, refreshError === undefined ? undefined : refreshFailureDetail(refreshError),
        ),
      };
    }
  }

  return { ok: true, auth, refreshed };
}

/**
 * 调一个账号级钩子。
 *
 * `hookName` 只允许 `usage` / `checkin` —— 用字面量联合而不是字符串，
 * 是为了让"想加第三个动作"必须显式改类型，而不是传个字面量就悄悄多一条路径。
 */
export async function runPluginAccountAction(
  input: PluginAccountActionInput,
  hookName: 'usage' | 'checkin',
): Promise<PluginAccountActionResult> {
  const now = input.now ?? Date.now;
  const startedAt = now();

  const instance = input.plugin.perProvider.get(input.provider);
  if (!instance) {
    return {
      ok: false,
      kind: 'plugin_not_loaded',
      data: null,
      message: `provider "${input.provider}" has no instance in this plugin (it may not declare it)`,
      latencyMs: 0,
      refreshed: false,
    };
  }

  const hook = instance.auth?.[hookName];
  if (typeof hook !== 'function') {
    return {
      ok: false,
      kind: 'unsupported',
      data: null,
      message: `this plugin does not implement \`auth.${hookName}\``,
      latencyMs: 0,
      refreshed: false,
    };
  }

  const cred = await credentialFor(input, input.provider);
  if (!cred.ok) {
    return {
      ok: false,
      kind: cred.kind,
      data: null,
      message: cred.message,
      latencyMs: now() - startedAt,
      refreshed: false,
    };
  }

  let raw: Record<string, unknown>;
  try {
    raw = await hook.call(instance.auth, async () => cred.auth);
  } catch (err) {
    /**
     * 插件用 throw 表达失败（autoclaw 的 checkin 就是这样：未登录直接 throw）。
     *
     * ── 这里不能原样把 message 抛给前端 ──
     * 那个 message 可能带 token 片段（上游的 401 响应体常回显它）。
     * 只取 `message` 字段并截断，绝不把整个错误对象序列化出去。
     */
    const e = err as Error & { signIn?: string };
    return {
      ok: false,
      kind: 'hook_failed',
      data: null,
      message: String(e?.message ?? 'plugin hook threw').slice(0, 300),
      latencyMs: now() - startedAt,
      refreshed: cred.refreshed,
    };
  }

  if (!raw || typeof raw !== 'object') {
    return {
      ok: false,
      kind: 'hook_failed',
      data: null,
      message: 'plugin hook returned a non-object',
      latencyMs: now() - startedAt,
      refreshed: cred.refreshed,
    };
  }

  /**
   * 插件用 `{ error }` 表达"拿到了响应但内容不行"。
   *
   * 这与 throw 的差别在于：**凭据没问题**，只是这次查不到
   * （autoclaw 的 `积分接口无数据（token 可能不属于该 host）`）。
   * 归到 `hook_failed` 但保留原文 —— 那句话比任何我们编的文案都准。
   */
  const errText = typeof raw.error === 'string' ? raw.error : null;
  if (errText) {
    return {
      ok: false,
      kind: 'hook_failed',
      data: null,
      message: errText.slice(0, 300),
      latencyMs: now() - startedAt,
      refreshed: cred.refreshed,
    };
  }

  return {
    ok: true,
    kind: 'ok',
    data: raw,
    message: null,
    latencyMs: now() - startedAt,
    refreshed: cred.refreshed,
  };
}
