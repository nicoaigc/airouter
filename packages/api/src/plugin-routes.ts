/**
 * 插件管理面（FR-23 / FR-24 / FR-25）。
 *
 * ── 启用是一个"有副作用"的动作，必须讲清它做了什么 ──
 *
 * 启用插件时会：
 *   1. 校验清单（已在加载期做过一次，这里再核，防运行期被改）
 *   2. 读本机凭据（**只读清单声明的路径**）
 *   3. 在 accounts 表建一条 `provider_type='plugin:<id>'` 的账户
 *   4. 把 token 写进该账户的 Key
 *   5. 该插件的模型不自动建绑定 —— 绑定是**使用者的路由决策**，
 *      插件只能"提供模型"，不能"替你做选择"
 *
 * 第 5 点很重要：如果启用插件就自动建别名绑定，使用者的选路会被
 * 悄悄改变 —— 请求可能从原来的供应商跳到插件上，而使用者不知道。
 * PRD 的 FR-24 说的是"产出可用模型并接入既有候选展开"，
 * 指的是**模型可见、可被绑定**，不是"自动绑定"。
 *
 * ── 停用必须立即生效（FR-25）──
 * 停用时把对应账户标为 disabled —— 候选展开本来就会过滤
 * `account.status !== 'active'`，所以下一次请求就看不到它了，
 * 不需要重启。这是"伪装成账户"这个设计的另一个好处。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import {
  materializePlugin,
  pluginIdFromProviderType,
  pluginProviderType,
  type PluginRegistry,
} from '@airouter/plugins';
import {
  addExternalKey,
  changeSupplierStatus,
  createSupplier,
  listSuppliers,
  patchSupplier,
} from '@airouter/admin';
import { listAccountKeys, type Database } from '@airouter/storage';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

export interface PluginRoutesOptions {
  database: Database;
  registry: PluginRegistry;
  /** 测试注入：插件要读的 home 目录 */
  homeDir?: string;
}

export function registerPluginRoutes(app: FastifyInstance, opts: PluginRoutesOptions): void {
  const { database: db, registry } = opts;

  const guard = async <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    run: () => Promise<T>,
  ): Promise<T | void> => {
    try {
      return await run();
    } catch (err) {
      req.log.error({ error: (err as Error).message }, '[plugins] route failed');
      return reply.code(500).send(
        errorBody(ERROR_CODES.INTERNAL_ERROR, 'internal error', traceIdFor(req)),
      );
    }
  };

  /** 列表：清单、启用状态、权限，**绝不返回凭据**（FR-23） */
  app.get(`${P}/plugins`, (_req, reply) =>
    guard(_req, reply, async () => ({ data: registry.summaries() }))
  );

  /**
   * 启用插件。
   *
   * 需要显式传 `acknowledgedPaths` —— 逐项确认将读取的凭据路径。
   * 这是 PRD 的硬要求（Q-18）：不给"一键启用"这种不看清单的入口。
   */
  app.post<{ Params: { id: string }; Body: { acknowledgedPaths?: string[] } }>(
    `${P}/plugins/:id/enable`,
    (req, reply) => guard(req, reply, async () => {
      const pluginId = req.params.id;
      const summary = registry.summaries().find((s) => s.id === pluginId);
      if (!summary) {
        return reply.code(404).send(errorBody(ERROR_CODES.NOT_FOUND, 'plugin not found', traceIdFor(req)));
      }

      const acknowledged = req.body?.acknowledgedPaths ?? [];
      const manifest = registry.enabledPlugins().find((m) => m.id === pluginId)
        // 未启用的插件不在 enabledPlugins 里，需要从 summaries 反查声明路径；
        // registry.enable 会自己校验 acknowledged 是否覆盖声明的路径
        ?? null;

      /**
       * 先调 registry.enable 做授权校验（它会检查 acknowledged 是否覆盖声明路径）。
       * 用 `enabledPlugins` 拿不到未启用的 manifest，所以这里先 enable，
       * 成功后再取 manifest —— 顺序不能反。
       */
      if (manifest === null) {
        const ok = registry.enable(pluginId, { acknowledgedPaths: acknowledged });
        if (!ok) {
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST,
            'enable rejected: `acknowledgedPaths` must cover every declared readable path',
            traceIdFor(req),
            { declaredPaths: summary.permissions.readablePaths },
          ));
        }
      }

      /* 取回 manifest（现在它一定在 enabledPlugins 里） */
      const enabled = registry.enabledPlugins().find((m) => m.id === pluginId);
      if (!enabled) {
        // enable 成功但拿不到 manifest，说明 registry 实现有问题；回滚并报错
        registry.disable(pluginId);
        return reply.code(500).send(
          errorBody(ERROR_CODES.INTERNAL_ERROR, 'plugin enabled but manifest unavailable', traceIdFor(req)),
        );
      }

      /**
       * 实体化：读凭据 → 建账户 → 写 Key。
       *
       * 任何一步失败都要**回滚 registry 的启用状态** ——
       * 否则会出现"界面显示已启用，但没有对应账户"的鬼状态，
       * 使用者会以为插件在提供模型，实际什么都没发生。
       */
      const mat = await materializePlugin(enabled, {
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      });

      if (!mat.ok) {
        registry.disable(pluginId);
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `plugin activation failed: ${mat.message}`,
          traceIdFor(req),
          { errorCode: mat.errorCode },
        ));
      }

      const m = mat.value;
      const providerType = pluginProviderType(pluginId);

      /* 已存在则复用（幂等启用），否则新建 */
      const existing = (await listSuppliers(db)).find((s) => s.providerType === providerType);

      let accountPk: string;
      if (existing) {
        accountPk = existing.accountPk;
        /**
         * 复用时刷新 base_url 与状态 —— 插件可能升级后换了地址。
         * 但**不动 Key**：token 可能仍然有效，重新写一遍会浪费一次
         * 凭据读取（而且如果读取失败，会把原本能用的 Key 清掉）。
         */
        await patchSupplier(db, accountPk, {
          openaiBaseUrl: m.protocol === 'openai_chat' ? m.baseUrl : null,
          anthropicBaseUrl: m.protocol === 'anthropic_messages' ? m.baseUrl : null,
          status: 'active',
        });
      } else {
        const created = await createSupplier(db, {
          name: `plugin:${pluginId}`,
          providerType,
          ...(m.protocol === 'openai_chat' ? { openaiBaseUrl: m.baseUrl } : {}),
          ...(m.protocol === 'anthropic_messages' ? { anthropicBaseUrl: m.baseUrl } : {}),
          ...(m.authStyle === 'x-api-key' ? { anthropicAuthStyle: 'x-api-key' } : {}),
        });
        accountPk = created.accountPk;
      }

      /**
       * 写 Key。**只在没有可用 Key 时写** ——
       * 每次启用都追加一条会让同一个 token 堆成多份 Key，
       * 而选路会把它当成多个独立候选（同一个账户被尝试多次）。
       */
      const keys = await listAccountKeys(db, accountPk);
      const hasActive = keys.some((k) => k.status === 'active');
      if (!hasActive) {
        /**
         * 用 addExternalKey 而不是 addKey：后者有人手输入的最短长度校验，
         * 而插件 token 的长度由外部供应商决定，我们无权要求。
         */
        await addExternalKey(db, accountPk, m.token, 'plugin credential');
      }

      return {
        pluginId,
        enabled: true,
        accountPk,
        protocol: m.protocol,
        /**
         * 明确告诉调用方"模型还没被绑定"。
         * 不返回这个字段的话，使用者会以为启用完就能用了，
         * 然后请求别名时得到 404 却不知道差在哪一步。
         */
        modelsAvailable: m.modelIds,
        nextStep: 'create alias bindings to route traffic to these models',
      };
    })
  );

  /**
   * 停用插件（FR-25：立即生效，无需重启）。
   *
   * 把对应账户标 disabled —— 候选展开本来就过滤非 active 账户，
   * 所以下一次请求就看不到它的模型了。
   * **不删账户**：删了会连带删掉绑定（外键 cascade），
   * 使用者重新启用时还要重建绑定。停用是可逆的，删除不是。
   */
  app.post<{ Params: { id: string } }>(
    `${P}/plugins/:id/disable`,
    (req, reply) => guard(req, reply, async () => {
      const pluginId = req.params.id;
      const summary = registry.summaries().find((s) => s.id === pluginId);
      if (!summary) {
        return reply.code(404).send(errorBody(ERROR_CODES.NOT_FOUND, 'plugin not found', traceIdFor(req)));
      }

      registry.disable(pluginId);

      const providerType = pluginProviderType(pluginId);
      const acc = (await listSuppliers(db)).find((s) => s.providerType === providerType);

      if (acc) {
        await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
      }

      return {
        pluginId,
        enabled: false,
        accountDisabled: Boolean(acc),
        /**
         * 明确说明绑定还在。使用者可能疑惑"停了为什么别名还列着它"——
         * 因为绑定是配置，不是运行时状态。请求时它会因为账户停用被跳过。
         */
        note: 'existing alias bindings are kept but will be skipped at routing time',
      };
    })
  );

  /**
   * 插件账户一览。让使用者能看出"哪些账户是插件带来的" ——
   * 否则插件账户混在普通供应商里，停用时不知道该找哪个。
   */
  app.get<{ Params: { id: string } }>(`${P}/plugins/:id/account`, (req, reply) =>
    guard(req, reply, async () => {
      const pluginId = req.params.id;
      const providerType = pluginProviderType(pluginId);
      const acc = (await listSuppliers(db)).find((s) => s.providerType === providerType);
      if (!acc) {
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, 'plugin has no materialized account', traceIdFor(req)),
        );
      }
      return {
        ...acc,
        pluginId: pluginIdFromProviderType(acc.providerType),
      };
    })
  );
}
