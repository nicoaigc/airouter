/**
 * 目录刷新的编排（FR-27 / FR-28）。
 *
 * 把三件事串起来：拉取（catalog）→ 合并（catalog）→ 落库（storage）。
 * 为什么单独一个编排文件而不是塞进路由：
 *
 *  1. 它需要**单个账户**的完整上下文（base_url、认证风格、密钥），
 *     而这些在路由层是散落的。
 *  2. 失败路径必须**记录 sync_run**，而不只是返回错误 ——
 *     否则"从来没刷新过"与"每次刷新都失败"在界面上看起来一样。
 *  3. 它是**后台任务**（NFR-19），不该被 HTTP 请求的生命周期绑住。
 *
 * ── 失败时的三件必须做的事 ──
 *  ① 保留上一版目录（**绝不清空**）
 *  ② 记一条 result=failed 的 sync_run，带明确 errorCode
 *  ③ 把错误码原样返回给调用方，不要改写成"刷新失败"——那样无从排查
 */
import { fetchModelCatalog, mergeCatalog, type CatalogFetchError } from '@airouter/catalog';
import type { CatalogRow } from '@airouter/contracts';
import {
  applyCatalogMerge,
  listCatalogOfAccount,
  recordSyncRun,
  type Database,
} from '@airouter/storage';

export interface RefreshAccountCatalogOptions {
  db: Database;
  accountPk: string;
  baseUrl: string;
  authStyle: 'bearer' | 'x-api-key';
  secret: string;
  now?: () => Date;
  /** 注入点：测试不给真实网络 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /**
   * 插件账户的模型清单（D-45）。
   *
   * ── 为什么它取代 `baseUrl` + HTTP ──
   * 插件账户的 `base_url` 是占位地址（账户站点），拼 `/v1/models` 必然 404。
   * 传了这个字段就**不再发任何请求**，直接拿这份清单去合并 ——
   * 它是插件 `config()` 注册的静态模型表，比上游 `/v1/models` 更权威
   * （订阅制通道通常根本不开放那个端点）。
   *
   * 传 `[]` 与不传要区分开：
   *   · 不传 → 走 HTTP（普通供应商账户）
   *   · 传 `[]` → 插件账户但拿不到清单，**明确失败**并说明原因，
   *     绝不把空清单当成"模型全下线"写进目录
   */
  pluginModelIds?: string[];
}

/**
 * 刷新结果。
 *
 * `errorCode` 比 `CatalogFetchError` 多一格 `plugin_models_unavailable`：
 * 那不是"拉取失败"，而是"这个账户不该走拉取"（D-45）。
 * 两者对使用者的含义完全不同 —— 前者去查网络/密钥，后者去查插件清单。
 */
export type RefreshErrorCode = CatalogFetchError | 'plugin_models_unavailable';

export interface RefreshResult {
  accountPk: string;
  ok: boolean;
  added: number;
  unavailable: number;
  unchanged: number;
  /** 人工行与上游冲突的模型 id（需复核） */
  conflicts: string[];
  errorCode: RefreshErrorCode | null;
  message: string | null;
  latencyMs: number;
  runPk: string | null;
}

/**
 * 刷新单个账户的目录。
 *
 * 返回值不抛异常：一次刷新失败是**正常业务事件**（上游可能临时挂了），
 * 用异常表达会让批量刷新时一个账户失败就中断全部。
 */
export async function refreshAccountCatalog(
  opts: RefreshAccountCatalogOptions,
): Promise<RefreshResult> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now();

  /* ── 1. 拉取 ── */
  /**
   * 插件账户走静态清单，不发请求（D-45）。
   *
   * `pluginModelIds` 只要**传了**（哪怕空数组）就说明这是插件账户，
   * 不能回落到 HTTP —— 那个地址是占位值，问了只会得到 404，
   * 然后把「问错对象」伪装成「上游不支持」。
   */
  const usePluginModels = opts.pluginModelIds !== undefined;
  const pluginIds = opts.pluginModelIds ?? [];

  if (usePluginModels && pluginIds.length === 0) {
    /**
     * 插件账户但拿不到模型清单：**明确失败，不动目录**。
     *
     * 空清单绝不能当成"所有模型都下线"——那会把已经绑好的别名
     * 一次性标成 unavailable，使用者看到的是"我的模型突然全没了"，
     * 而真实原因是这个插件的 `config()` 没有注册 `models`。
     */
    const endedAt = now();
    let runPk: string | null = null;
    try {
      runPk = await recordSyncRun(opts.db, {
        accountPk: opts.accountPk,
        startedAt,
        endedAt,
        result: 'failed',
        added: 0,
        unavailable: 0,
        unchanged: 0,
        errorCode: 'plugin_models_unavailable',
      });
    } catch {
      // 记录失败不该让"刷新失败"变成"刷新抛异常"
    }
    return {
      accountPk: opts.accountPk,
      ok: false,
      added: 0,
      unavailable: 0,
      unchanged: 0,
      conflicts: [],
      errorCode: 'plugin_models_unavailable',
      message:
        'this is a plugin account: its catalog comes from the plugin\'s own model list, '
        + 'not from a `/v1/models` request. The loaded plugin registered no models for this '
        + 'provider — check that the plugin is enabled and its `config()` declares `models`',
      latencyMs: 0,
      runPk,
    };
  }

  const fetched = usePluginModels
    ? {
        ok: true as const,
        modelIds: pluginIds,
        latencyMs: 0,
      }
    : await fetchModelCatalog({
        baseUrl: opts.baseUrl,
        authStyle: opts.authStyle,
        secret: opts.secret,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });

  if (!fetched.ok || !fetched.modelIds) {
    /**
     * 失败：**不动目录**，只记 sync_run。
     *
     * 这里不能"清空再写" —— 一次网络抖动就会让使用者看到
     * "模型全没了"，而实际上什么都没变。
     */
    const endedAt = now();
    let runPk: string | null = null;
    try {
      runPk = await recordSyncRun(opts.db, {
        accountPk: opts.accountPk,
        startedAt,
        endedAt,
        result: 'failed',
        added: 0,
        unavailable: 0,
        unchanged: 0,
        errorCode: fetched.errorCode ?? 'unknown',
      });
    } catch {
      // 记录失败不该让"刷新失败"变成"刷新抛异常"
    }

    return {
      accountPk: opts.accountPk,
      ok: false,
      added: 0,
      unavailable: 0,
      unchanged: 0,
      conflicts: [],
      errorCode: fetched.errorCode ?? null,
      message: fetched.message ?? null,
      latencyMs: fetched.latencyMs,
      runPk,
    };
  }

  /* ── 2. 合并（纯函数，不碰库）── */
  const existing = await listCatalogOfAccount(opts.db, opts.accountPk);

  /**
   * `mergeCatalog` 期望 `CatalogRow[]`（含 catalogPk 与 accountPk）。
   * 从库里读出来的行已经带了 catalogPk，直接映射即可 ——
   * **不要重新生成**，否则 upsert 会插出重复行（唯一键会让它变成
   * onConflictDoUpdate 走 status 分支，看起来能跑但丢了人工标记）。
   */
  const existingRows: CatalogRow[] = existing.map((r) => ({
    catalogPk: r.catalogPk,
    accountPk: opts.accountPk,
    realModel: r.realModel,
    displayName: r.displayName,
    source: r.source as CatalogRow['source'],
    status: r.status as CatalogRow['status'],
    lastSeenAt: r.lastSeenAt,
  }));

  const merged = mergeCatalog({
    existing: existingRows,
    fetchedIds: fetched.modelIds,
    accountPk: opts.accountPk,
    atUtc: now(),
  });

  /* ── 3. 落库 ── */
  await applyCatalogMerge(opts.db, opts.accountPk, merged.rows.map((r) => ({
    realModel: r.realModel,
    displayName: r.displayName,
    source: r.source,
    status: r.status,
    lastSeenAt: r.lastSeenAt,
  })));

  const endedAt = now();
  let runPk: string | null = null;
  try {
    runPk = await recordSyncRun(opts.db, {
      accountPk: opts.accountPk,
      startedAt,
      endedAt,
      result: 'ok',
      added: merged.added,
      unavailable: merged.unavailable,
      unchanged: merged.unchanged,
      errorCode: null,
    });
  } catch {
    // 记录失败不影响目录已经落库的事实
  }

  return {
    accountPk: opts.accountPk,
    ok: true,
    added: merged.added,
    unavailable: merged.unavailable,
    unchanged: merged.unchanged,
    conflicts: merged.conflicts,
    errorCode: null,
    message: null,
    latencyMs: fetched.latencyMs,
    runPk,
  };
}
