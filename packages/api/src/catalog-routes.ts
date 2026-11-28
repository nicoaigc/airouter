/**
 * 模型目录管理面（FR-27 / FR-28）。
 *
 * 六个端点：
 *   GET    /model-catalog            看目录（含 source 与 status）
 *   POST   /model-catalog            手动登记一个模型 ID（供应商没有 /v1/models 时用）
 *   DELETE /model-catalog/:catalogPk 撤销一个目录条目
 *   DELETE /model-catalog/unavailable 一键清除全部不可用条目
 *   POST   /model-catalog/refresh    手动触发刷新（Q-16 默认手动，不做定时器）
 *   GET    /model-catalog/sync-runs  看同步历史
 *
 * ── 为什么刷新是 POST 而不是 GET ──
 * 它有副作用（写库），且不是幂等读操作。用 GET 会让"浏览器预取"
 * 或"链接预览"这类行为意外触发刷新。
 *
 * ── 为什么不做定时器 ──
 * Q-16 明确"默认手动"。定时器一旦加上，就要处理"多个实例各自定时"
 * 与"刷新失败重试"的复杂度，而这些在单人自用场景下没有收益。
 * 需要定时就用系统 cron 调这个端点。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES, manualCatalogInput } from '@airouter/contracts';
import { modelsFromPlugin, refreshAccountCatalog } from '@airouter/catalog';
import { listSuppliers } from '@airouter/admin';
import type { RuntimePluginRegistry } from '@airouter/plugins';
import {
  DEFAULT_PLUGIN_SLOT,
  getAccount,
  listAccountKeys,
  listAllCatalog,
  listBindableModels,
  listCatalogOfAccount,
  listSyncRuns,
  pickSecretForDelivery,
  removeCatalogEntry,
  removeUnavailableCatalogEntries,
  upsertManualCatalogEntry,
  type Database,
} from '@airouter/storage';
import { traceIdFor } from './trace';
import { modelAuthFor } from './plugin-model-auth';
import { pluginSlotContext } from './plugin-slot-context';

const P = '/api/v1/admin';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 批量刷新里每个账户的结果行。
 *
 * results 数组把「前置失败」（没 base_url / 没 key）与「刷新完成的 RefreshResult」
 * 混在一起，后者没有 accountName、前者没有 added/conflicts —— 用统一类型描述，
 * 避免下游访问可选字段时反复断言。
 */
interface RefreshResultItem {
  accountPk: string;
  accountName: string;
  ok: boolean;
  /** 纯人工目录被有意跳过：既不是成功拉取，也不是失败。 */
  skipped?: boolean;
  added?: number;
  unavailable?: number;
  unchanged?: number;
  conflicts?: string[];
  errorCode?: string | null;
  message?: string | null;
  latencyMs?: number;
  runPk?: string | null;
}

/**
 * 纯人工目录判定：目录里有 manual/legacy 条目，且**没有任何** discovered 条目。
 *
 * 这类账户（典型如火山 Agent Plan 企业版）没有 `/v1/models`，拉取只会 404 ——
 * 既然真实模型 ID 已经由人登记进目录，刷新就不该再碰它。
 *
 * 两个边界必须守住：
 *  - 目录为空（既无 manual 也无 discovered）不算 —— 让它正常首拉，
 *    否则新建账户会被永久跳过，目录永远空着；
 *  - 混合目录（manual + discovered）不算 —— discovered 那部分仍要更新，
 *    manual 行由 merge 层保护不会被覆盖，照常拉取是正确行为。
 */
function isManualOnlyCatalog(rows: Array<{ source: string }>): boolean {
  let hasManual = false;
  for (const row of rows) {
    if (row.source === 'discovered') return false;
    if (row.source === 'manual' || row.source === 'legacy') hasManual = true;
  }
  return hasManual;
}

export interface CatalogRoutesOptions {
  database: Database;
  /** 注入点：测试不给真实网络 */
  fetchImpl?: typeof fetch;
  /**
   * 运行时插件注册表（D-45）。
   *
   * 插件账户的目录来自插件自己注册的模型表，不是 `/v1/models` ——
   * 它们的 `base_url` 是占位地址（`https://account.minimax.cn` 这类
   * 账户站点），拼上 `/v1/models` 必然 404。没有这个注册表时，
   * 插件账户会明确报 `plugin_models_unavailable` 而不是静默 404。
   */
  runtimeRegistry?: RuntimePluginRegistry;
}

export function registerCatalogRoutes(app: FastifyInstance, opts: CatalogRoutesOptions): void {
  const db = opts.database;

  /**
   * 统一包装。只兜 5xx —— 业务错误（404/400）由各 handler 显式返回，
   * 不该被这里吞成一个笼统的 500。
   */
  const guard = async <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    run: () => Promise<T>,
  ): Promise<T | void> => {
    try {
      return await run();
    } catch (err) {
      req.log.error({ error: (err as Error).message }, '[catalog] route failed');
      return reply.code(500).send(
        errorBody(ERROR_CODES.INTERNAL_ERROR, 'internal error', traceIdFor(req)),
      );
    }
  };

  /** 目录列表。可按账户过滤；也可只取"可绑定"的（新建绑定时的下拉） */
  app.get<{ Querystring: { accountPk?: string; bindable?: string } }>(
    `${P}/model-catalog`,
    (req, reply) => guard(req, reply, async () => {
      const { accountPk, bindable } = req.query;

      if (accountPk && bindable === '1') {
        /**
         * FR-28：下线模型不得出现在新建绑定的可选列表。
         * 已存在的绑定保留 —— 那条规则在绑定接口里，不在这里。
         */
        const rows = await listBindableModels(db, accountPk);
        return { data: rows, mode: 'bindable' };
      }

      if (accountPk) {
        /**
         * 单账户视图：直接查该账户，不用"全量再过滤"——
         * 全量查在账户多、目录条目多时会做很多无用功，
         * 且过滤条件得写在内存里，容易写成永远为真的谓词。
         */
        const rows = await listCatalogOfAccount(db, accountPk);
        return { data: rows, mode: 'account' };
      }

      const rows = await listAllCatalog(db);
      return { data: rows, mode: 'all' };
    })
  );

  /**
   * 手动登记一个模型 ID。
   *
   * 供应商有标准 /v1/models 时不需要它 —— 拉取即可。
   * 但像火山 Agent Plan 企业版这种只暴露 chat 端点、没有 models 端点的
   * 供应商，自动刷新永远 404；真实模型 ID 是已知的，就该允许人直接登记。
   *
   * 命中同账户同 realModel 时是**覆盖**（改显示名/状态），不是 409 ——
   * 重复提交同一表单不该报错，这也是 upsert 而非 insert 的理由。
   */
  app.post(`${P}/model-catalog`, (req, reply) => guard(req, reply, async () => {
    const parsed = manualCatalogInput.safeParse(req.body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join('.') || 'body'}: ${i.message}`)
        .join('；');
      return reply.code(400).send(
        errorBody(ERROR_CODES.INVALID_REQUEST, detail || 'invalid request body', traceIdFor(req)),
      );
    }
    const input = parsed.data;
    const acc = await getAccount(db, input.accountPk);
    if (!acc) {
      return reply.code(404).send(
        errorBody(ERROR_CODES.NOT_FOUND, 'account not found', traceIdFor(req)),
      );
    }
    const row = await upsertManualCatalogEntry(db, input);
    return reply.code(201).send(row);
  }));

  /**
   * 一键清除全部不可用条目。
   *
   * 静态路径要在 `/model-catalog/:catalogPk` **之前**注册：路由库的静态段
   * 本来就优先于参数段，但显式顺序让这个意图不会在后续重构里被破坏 ——
   * 否则 `unavailable` 会被当成 catalogPk 吃掉，回一个 400。
   *
   * 只删 status='unavailable'；active 条目一律不动。返回 removed 让调用方
   * 回显真实删除数（清理期间可能有并发刷新，估算值不可靠）。
   */
  app.delete(`${P}/model-catalog/unavailable`, (req, reply) => guard(req, reply, async () => {
    const removed = await removeUnavailableCatalogEntries(db);
    return { removed };
  }));

  /** 撤销一个目录条目。只按 catalogPk 定位，但要求它属于指定账户。 */
  app.delete<{ Params: { catalogPk: string }; Querystring: { accountPk?: string } }>(
    `${P}/model-catalog/:catalogPk`,
    (req, reply) => guard(req, reply, async () => {
      const { catalogPk, accountPk } = { ...req.params, ...req.query };
      if (!accountPk || !UUID_RE.test(accountPk) || !UUID_RE.test(catalogPk)) {
        return reply.code(400).send(
          errorBody(ERROR_CODES.INVALID_REQUEST, 'invalid accountPk or catalogPk', traceIdFor(req)),
        );
      }
      const removed = await removeCatalogEntry(db, { accountPk, catalogPk });
      if (!removed) {
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, 'catalog entry not found', traceIdFor(req)),
        );
      }
      return { ok: true };
    })
  );

  /**
   * 手动刷新。
   *
   * 两种调用方式：
   *   POST /model-catalog/refresh           刷新所有 active 账户
   *   POST /model-catalog/refresh?accountPk=  只刷一个
   *
   * 批量刷新时**单个账户失败不影响其他账户** —— 这正是"逐个返回结果"
   * 而不是"整批 500"的理由：三个账户里有一个挂了，
   * 另外两个的目录仍然该更新。
   *
   * 纯人工目录账户（有 manual/legacy 条目、无 discovered 条目，如火山
   * Agent Plan 企业版）会被**跳过**而非拉取出错：这类账户没有 /v1/models，
   * 真实模型由人登记。跳过项在 results 里标 `skipped: true`，
   * 既不记失败也不记 sync_run。
   */
  app.post<{ Querystring: { accountPk?: string } }>(
    `${P}/model-catalog/refresh`,
    (req, reply) => guard(req, reply, async () => {
      const target = req.query.accountPk;

      const accountsToRefresh: Array<{ accountPk: string; name: string }> = [];
      if (target) {
        const acc = await getAccount(db, target);
        if (!acc) {
          return reply.code(404).send(errorBody(ERROR_CODES.NOT_FOUND, 'account not found', traceIdFor(req)));
        }
        accountsToRefresh.push({ accountPk: acc.accountPk, name: acc.name });
      } else {
        /**
         * 批量模式：读账户列表，只刷 active 的 ——
         * 停用账户去拉目录没有意义，还会白烧一次请求。
         */
        const suppliers = await listSuppliers(db);
        for (const s of suppliers) {
          if (s.status === 'active') accountsToRefresh.push({ accountPk: s.accountPk, name: s.name });
        }
      }

      const results: RefreshResultItem[] = [];
      for (const acc of accountsToRefresh) {
        const full = await getAccount(db, acc.accountPk);
        if (!full) {
          results.push({
            accountPk: acc.accountPk, accountName: acc.name,
            ok: false, errorCode: 'account_missing', message: 'account disappeared during refresh',
          });
          continue;
        }

        /**
         * ── 插件账户：走插件自己的模型表（D-45 → D-69 实时优先）──
         *
         * 判断依据是 `providerType` 以 `plugin:` 开头 —— 与 D-38 的
         * 供应商只读守卫同一口径。**不能靠 base_url 是否像占位地址来猜**：
         * 那是一个字符串匹配，插件换个域名就会静默退回 HTTP 路径，
         * 而症状还是 404。
         *
         * D-69：`authFor` 把账户凭据交给插件的 `models()`，让它问自己的
         * 权威端点拿实时列表；没登录或读取失败时插件/我们都会回退静态表。
         */
        const isPluginAccount = full.providerType.startsWith('plugin:');
        if (isPluginAccount) {
          const pluginId = full.providerType.slice('plugin:'.length);
          const provider = full.pluginProvider;
          const entry = opts.runtimeRegistry?.get(pluginId) ?? null;

          if (!entry || !entry.plugin) {
            results.push({
              accountPk: acc.accountPk, accountName: acc.name,
              ok: false, added: 0, unavailable: 0, unchanged: 0, conflicts: [],
              errorCode: 'plugin_not_loaded',
              message: entry
                ? `plugin "${pluginId}" is installed but its code is not loaded (${entry.error ?? entry.loadOutcome}); enable it first`
                : `plugin "${pluginId}" is not registered; install and enable it first`,
              latencyMs: 0, runPk: null,
            });
            continue;
          }
          if (!provider) {
            results.push({
              accountPk: acc.accountPk, accountName: acc.name,
              ok: false, added: 0, unavailable: 0, unchanged: 0, conflicts: [],
              errorCode: 'plugin_models_unavailable',
              message: 'this plugin account has no provider bound, so there is no channel to read models from',
              latencyMs: 0, runPk: null,
            });
            continue;
          }

          const instances = entry.plugin.perProvider;
          /**
           * ── 必须把账号槽位绑到调用上下文里 ──
           * `models()` 不是纯读：部分插件（meoo）在里面取当前凭据，token 过期时
           * 会自己续期并回调 `client.auth.set`。那个回调不带账号信息，宿主只从
           * `pluginSlotContext` 取槽位；这里不包，新 token 就会写进 `default`，
           * 而账号槽位留下的还是已经作废的一次性 refresh token —— 症状是
           * "每天都要重新登录"，而日志里续期看起来是成功的。
           * 下面的 `authFor` 读的是账号槽位，回写也必须是同一个槽位。
           */
          const slot = full.pluginSlot ?? DEFAULT_PLUGIN_SLOT;
          const ids = await pluginSlotContext.run(slot, () => modelsFromPlugin(
            {
              instanceFor: (p) => instances.get(p) ?? null,
              authFor: modelAuthFor(db, pluginId, slot),
            },
            provider,
          ));

          const r = await refreshAccountCatalog({
            db,
            accountPk: acc.accountPk,
            /** 不参与请求，只为满足签名；插件路径下不会被用到 */
            baseUrl: full.anthropicBaseUrl ?? full.openaiBaseUrl ?? 'https://plugin.invalid',
            authStyle: 'bearer',
            secret: '',
            pluginModelIds: ids,
          });
          results.push({ ...r, accountName: acc.name });
          continue;
        }

        /**
         * ── 纯人工目录账户：跳过拉取（火山这类没有 /v1/models 的供应商）──
         *
         * 判定基于目录内容而非账户名/base_url 字符串：
         * 有 manual/legacy 条目且无 discovered 条目 = 这个人明确在人工维护目录，
         * 拉取只会 404 报错。跳过并记录 skipped，让调用方知道「有意没拉」，
         * 而不是失败、也不是假装成功。
         *
         * 放在插件分支之后：插件账户走自己的模型表，不参与这个判定；
         * 放在 base_url/key 检查之前：这类账户连这些检查都不该触发。
         *
         * 不记 sync_run —— 没发生拉取，就不该在同步历史里留一条成功/失败记录。
         */
        const existingRows = await listCatalogOfAccount(db, acc.accountPk);
        if (isManualOnlyCatalog(existingRows)) {
          results.push({
            accountPk: acc.accountPk,
            accountName: acc.name,
            ok: true,
            skipped: true,
            errorCode: null,
            message: 'skipped: catalog is manually maintained (no /v1/models upstream)',
            latencyMs: 0,
            runPk: null,
          });
          continue;
        }

        /**
         * 目录地址只从**已校验的 base_url** 派生（NFR-18）。
         * 有 anthropicBaseUrl 时优先用它 —— Anthropic 的 `/v1/models`
         * 更可能列出该账户真能用的模型。
         */
        const baseUrl = full.anthropicBaseUrl ?? full.openaiBaseUrl;
        if (!baseUrl) {
          results.push({
            accountPk: acc.accountPk, accountName: acc.name,
            ok: false, errorCode: 'bad_url', message: 'account has no base_url configured',
          });
          continue;
        }

        /**
         * 取密钥。没有可用 Key 时目录拉取必然 401，
         * 直接给明确原因，别浪费一次往返。
         */
        const keys = await listAccountKeys(db, acc.accountPk);
        const activeKey = keys.find((k) => k.status === 'active');
        if (!activeKey) {
          results.push({
            accountPk: acc.accountPk, accountName: acc.name,
            ok: false, errorCode: 'no_active_key', message: 'account has no active key',
          });
          continue;
        }

        const secretRow = await pickSecretForDelivery(db, activeKey.keyPk);
        if (!secretRow) {
          results.push({
            accountPk: acc.accountPk, accountName: acc.name,
            ok: false, errorCode: 'no_active_key', message: 'key became unavailable',
          });
          continue;
        }

        const r = await refreshAccountCatalog({
          db,
          accountPk: acc.accountPk,
          baseUrl,
          authStyle: full.anthropicAuthStyle === 'bearer' ? 'bearer' : (full.anthropicBaseUrl ? 'x-api-key' : 'bearer'),
          secret: secretRow.secret,
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        });

        results.push({ ...r, accountName: acc.name });
      }

      return {
        /** 每个账户一条，**失败也在这条数组里**而不是整批报错 */
        results,
        summary: {
          total: results.length,
          ok: results.filter((r) => r.ok && !r.skipped).length,
          skipped: results.filter((r) => r.skipped).length,
          failed: results.filter((r) => !r.ok).length,
        },
      };
    })
  );

  /** 同步历史 */
  app.get<{ Querystring: { accountPk?: string; limit?: string } }>(
    `${P}/model-catalog/sync-runs`,
    (req, reply) => guard(req, reply, async () => {
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`limit` must be >= 1', traceIdFor(req)));
      }
      const rows = await listSyncRuns(db, {
        ...(req.query.accountPk ? { accountPk: req.query.accountPk } : {}),
        limit,
      });
      return { data: rows };
    })
  );
}
