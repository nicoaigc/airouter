/**
 * 模型目录管理面（FR-27 / FR-28）。
 *
 * 三个端点：
 *   GET  /model-catalog            看目录（含 source 与 status）
 *   POST /model-catalog/refresh    手动触发刷新（Q-16 默认手动，不做定时器）
 *   GET  /model-catalog/sync-runs  看同步历史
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
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import { modelsFromPlugin, refreshAccountCatalog } from '@airouter/catalog';
import { listSuppliers } from '@airouter/admin';
import type { RuntimePluginRegistry } from '@airouter/plugins';
import {
  getAccount,
  listAccountKeys,
  listAllCatalog,
  listBindableModels,
  listCatalogOfAccount,
  listSyncRuns,
  pickSecretForDelivery,
  type Database,
} from '@airouter/storage';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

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
   * 手动刷新。
   *
   * 两种调用方式：
   *   POST /model-catalog/refresh           刷新所有 active 账户
   *   POST /model-catalog/refresh?accountPk=  只刷一个
   *
   * 批量刷新时**单个账户失败不影响其他账户** —— 这正是"逐个返回结果"
   * 而不是"整批 500"的理由：三个账户里有一个挂了，
   * 另外两个的目录仍然该更新。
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

      const results = [];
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
         * ── 插件账户：走插件自己的模型表（D-45）──
         *
         * 判断依据是 `providerType` 以 `plugin:` 开头 —— 与 D-38 的
         * 供应商只读守卫同一口径。**不能靠 base_url 是否像占位地址来猜**：
         * 那是一个字符串匹配，插件换个域名就会静默退回 HTTP 路径，
         * 而症状还是 404。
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
          const ids = await modelsFromPlugin(
            { instanceFor: (p) => instances.get(p) ?? null },
            provider,
          );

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
          ok: results.filter((r) => r.ok).length,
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
