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
import { errorBody, ERROR_CODES, type PluginManifest } from '@airouter/contracts';
import {
  materializePlugin,
  pluginIdFromProviderType,
  pluginProviderType,
  type LoginSessionManager,
  type PluginRegistry,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import {
  addExternalKey,
  changeSupplierStatus,
  createSupplier,
  listSuppliers,
  patchSupplier,
} from '@airouter/admin';
import {
  listAccountKeys,
  setAccountPluginProvider,
  type Database,
} from '@airouter/storage';
import { registerPluginLoginRoutes } from './plugin-login-routes';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

export interface PluginRoutesOptions {
  database: Database;
  registry: PluginRegistry;
  /**
   * 运行时插件注册表（D-31）。不传时登录相关端点一律返回
   * `runtime_plugins_unavailable` —— 明确说"这个能力没装配"，
   * 而不是 404 让人以为路由写错了。
   */
  runtimeRegistry?: RuntimePluginRegistry;
  /** 登录会话管理器（进程内）；不传则每进程一个 */
  loginSessions?: LoginSessionManager;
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

  /**
   * 列表：清单、启用状态、权限，**绝不返回凭据**（FR-23）。
   *
   * ── 必须把两类插件合并返回 ──
   * 声明式在 `registry`，运行时在 `runtimeRegistry`，两者是**不同的注册表**
   * （目录层级、生命周期、风险等级都不同）。只返回 `registry.summaries()`
   * 的后果是：运行时插件（如 autoclaw）代码已加载、登录端点也能用，
   * 但**列表里根本看不到它** —— 使用者在页面上无从启用、无从登录，
   * 只能靠 curl 摸到那些端点。这属于"能力已实现但不可见"，
   * 比功能缺失更难自查。
   */
  app.get(`${P}/plugins`, (req, reply) =>
    guard(req, reply, async () => {
      const declarative = registry.summaries();
      /**
       * 运行时插件的 summary 形状与声明式不同源：`enabled` 的语义是
       * **代码已加载**（不是"清单里勾了勾"），`fingerprint` 恒为 null
       * （它没有声明式那种清单指纹），哈希以 `pinnedSha256` 单独给出。
       */
      const runtimeSummaries = (opts.runtimeRegistry?.all() ?? []).map((rt) => ({
        id: rt.id,
        version: rt.manifest.version,
        enabled: rt.plugin !== null,
        protocols: [...rt.manifest.protocols],
        permissions: {
          readablePaths: [...rt.manifest.permissions.readablePaths],
          allowedOutboundHosts: [...rt.manifest.permissions.allowedOutboundHosts],
          mayDecryptSecrets: rt.manifest.permissions.mayDecryptSecrets,
          mayReadSystemCredentials: rt.manifest.permissions.mayReadSystemCredentials,
        },
        fingerprint: null,
        autoDiscovery: false as const,
        executionModel: 'runtime' as const,
        providers: [...rt.providers],
        loginHints: [...(rt.manifest.runtime?.loginHints ?? [])],
        pinnedSha256: rt.manifest.runtime?.sha256 ?? null,
        /**
         * 加载失败原因。前端要能区分"没启用"和"启用了但加载炸了" ——
         * 两者的下一步动作完全不同（前者去启用，后者去修哈希/代码）。
         */
        loadError: rt.error,
      }));
      return { data: [...declarative, ...runtimeSummaries] };
    })
  );

  /**
   * 启用插件。
   *
   * 需要显式传 `acknowledgedPaths` —— 逐项确认将读取的凭据路径。
   * 这是 PRD 的硬要求（Q-18）：不给"一键启用"这种不看清单的入口。
   */
  app.post<{
    Params: { id: string };
    Body: { acknowledgedPaths?: string[]; acknowledgedCode?: boolean };
  }>(
    `${P}/plugins/:id/enable`,
    (req, reply) => guard(req, reply, async () => {
      const pluginId = req.params.id;

      /**
       * 运行时插件不在声明式 registry 里（两者目录与生命周期都不同），
       * 所以要**先查运行时注册表**。
       *
       * 不查的后果是 `POST /plugins/autoclaw/enable` 恒 404 ——
       * 而使用者在插件列表（`/plugins` 会把两类合并返回）里明明看到了它。
       * 那种"列表里有、点启用说没有"的错位最难自查。
       */
      const rtEntry = opts.runtimeRegistry?.get(pluginId) ?? null;
      const summary = registry.summaries().find((s) => s.id === pluginId)
        ?? (rtEntry
          ? {
              id: rtEntry.id,
              version: rtEntry.manifest.version,
              enabled: rtEntry.plugin !== null,
              protocols: [...rtEntry.manifest.protocols],
              permissions: {
                readablePaths: [...rtEntry.manifest.permissions.readablePaths],
                allowedOutboundHosts: [...rtEntry.manifest.permissions.allowedOutboundHosts],
                mayDecryptSecrets: rtEntry.manifest.permissions.mayDecryptSecrets,
                mayReadSystemCredentials: rtEntry.manifest.permissions.mayReadSystemCredentials,
              },
              fingerprint: null,
              autoDiscovery: false as const,
              executionModel: 'runtime' as const,
              providers: [...rtEntry.providers],
              loginHints: [...(rtEntry.manifest.runtime?.loginHints ?? [])],
              pinnedSha256: rtEntry.manifest.runtime?.sha256 ?? null,
            }
          : null);

      if (!summary) {
        return reply.code(404).send(errorBody(ERROR_CODES.NOT_FOUND, 'plugin not found', traceIdFor(req)));
      }

      /**
       * 运行时插件的"启用"有两层含义：
       *   ① 声明同意执行代码（`acknowledgedCode`）—— 这是闸门③
       *   ② 代码已加载（`enabledRuntimePlugins` 在启动时传入）
       *
       * 当前实现里 ② 只能通过配置重启完成：动态 import 一个新插件
       * 需要热替换注册表里所有引用，风险远大于收益。所以这里如实
       * 告诉使用者"要重启"，而不是假装启用了。
       */
      if (summary.executionModel === 'runtime' && !rtEntry) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND,
          `runtime plugin "${pluginId}" is not present in the runtime plugin dir`,
          traceIdFor(req),
        ));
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
      if (summary.executionModel === 'runtime') {
        /**
         * 运行时插件的授权是 `acknowledgedCode`（执行代码），不是路径。
         *
         * 缺它就拒绝 —— 与 `registry.enable` 里的闸门③同一条规则，
         * 只是在运行时这一侧单独实现：`registry` 里根本没有这条记录，
         * 调 `registry.enable` 只会返回 false（`record not found`），
         * 而那个 false 的语义是"插件不存在"，与"没确认执行代码"完全两回事。
         */
        if (req.body?.acknowledgedCode !== true) {
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST,
            'enable rejected: `acknowledgedCode: true` is required to execute third-party plugin code',
            traceIdFor(req),
            { executionModel: 'runtime', pinnedSha256: summary.pinnedSha256 },
          ));
        }
      } else if (manifest === null) {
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

      /**
       * 取回 manifest。
       *
       * 声明式：现在它一定在 `enabledPlugins()` 里。
       * 运行时：直接从运行时注册表拿 —— 它不在声明式 registry 里，
       * 硬查 `enabledPlugins()` 会得到"enable 成功但拿不到 manifest"的 500，
       * 而实际一切正常。
       */
      const enabled = summary.executionModel === 'runtime'
        ? rtEntry?.manifest ?? null
        : registry.enabledPlugins().find((m) => m.id === pluginId);
      if (!enabled) {
        // 声明式插件 enable 成功却拿不到 manifest，说明 registry 实现有问题；回滚并报错
        if (summary.executionModel !== 'runtime') registry.disable(pluginId);
        return reply.code(500).send(
          errorBody(ERROR_CODES.INTERNAL_ERROR, 'plugin enabled but manifest unavailable', traceIdFor(req)),
        );
      }

      const providerType = pluginProviderType(pluginId);

      /**
       * ── 两条执行模型的实体化差异（D-31）──
       *
       * 声明式：启用时**就能读到 token**（它在本机文件里），所以顺带建账户 + 写 Key。
       * 运行时：token 要**走登录流程**才拿得到，所以这里只建账户并把
       * `plugin_provider` 记上；Key 行留空，等登录成功后由凭据表驱动投递。
       *
       * 强行让运行时插件也过 `materializePlugin` 会立刻失败 ——
       * 它读的是 `manifest.subscription`，而运行时清单里没有这个字段
       * （两者互斥）。那个失败信息是"缺少 subscription 配置"，
       * 与使用者实际要做的事（去登录）完全无关。
       */
      const isRuntime = summary.executionModel === 'runtime';
      const m = isRuntime
        ? {
            pluginId,
            /**
             * 运行时插件的**实际**地址由插件的 loader 在运行时给出
             * （插件的 `fetch` 会自己拼 host），这里只是账户行必填的占位。
             *
             * 取清单声明白名单里的第一个域名，而不是留空：
             * ① `createSupplier` 要求至少一个 base_url（否则账户永远不可用，
             *    却会出现在列表里让人以为配好了）
             * ② 留空还会让候选展开阶段就把它跳过（`if (!baseUrl) continue`），
             *    于是插件账户**根本进不了选路**，表现为"启用了但从不被调用"。
             */
            baseUrl: firstDeclaredHost(enabled) ?? 'https://runtime-plugin.invalid',
            protocol: 'openai_chat' as const,
            authStyle: 'bearer' as const,
            token: '',
            modelIds: [] as string[],
          }
        : await (async () => {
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
            return mat.value;
          })();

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

      /**
       * 运行时插件要额外记下 "这个账户属于哪个 provider"（D-31）。
       *
       * 数据面靠它决定走插件 fetch 还是普通投递。不写这一列的话，
       * 插件账户会**退化成一个普通账户**：拿 Key 行里那份占位 token
       * 去直连插件声明的 host，得到 401，然后熔断按 auth 冻结 1 小时 ——
       * 症状是"登录了也没用"，而原因根本不在登录。
       *
       * 取第一个 provider：启用流程一次只能建一个账户（providerType 按插件 id），
       * 多 provider 的场景需要多账户，那是下一步（当前插件生态里
       * 多 provider 的只用于国内/国际二选一）。
       */
      if (summary.executionModel === 'runtime') {
        const firstProvider = summary.providers[0] ?? null;
        if (firstProvider) {
          await setAccountPluginProvider(db, accountPk, firstProvider);
        }
      }

      /**
       * ── `enabled` 必须反映**代码是否真的在进程里**，不是"接口调成功了" ──
       *
       * 运行时插件的启用分两层（见上方注释）：
       *   ① `acknowledgedCode` —— 本次请求能做到
       *   ② 代码加载 —— 只能靠 `RUNTIME_PLUGINS` + 重启
       *
       * 原先这里恒定返回 `enabled: true`，而没配 `RUNTIME_PLUGINS` 时
       * `rtEntry.plugin` 仍是 `null`。实测后果：
       *   POST /plugins/autoclaw/enable → {"enabled": true}
       *   GET  /plugins                 → enabled: false
       *   POST /auth/start              → 404 runtime plugin not loaded
       * 使用者看到"启用成功"，然后登录失败，且不知道差在哪 ——
       * 而真正要做的事（改配置 + 重启）在界面上一次都没提过。
       *
       * 所以这里拆成两个字段：
       *   `enabled`       = 代码已加载（与列表口径一致，避免两处互相矛盾）
       *   `acknowledged`  = 本次授权已记录（账户已建好，等代码加载）
       * 再加 `requiresRestart` 与 `RUNTIME_PLUGINS=<id>` 的具体指引。
       */
      const codeLoaded = summary.executionModel === 'runtime'
        ? rtEntry?.plugin !== null && rtEntry?.plugin !== undefined
        : true;

      return {
        pluginId,
        enabled: codeLoaded,
        ...(summary.executionModel === 'runtime'
          ? {
              acknowledged: true,
              /**
               * 没加载时必须把"下一步动作"写成可照抄的形式。
               * 只说"需要重启"仍会让人去猜变量名和格式。
               */
              ...(codeLoaded
                ? {}
                : {
                    requiresRestart: true,
                    nextAction: 'restart_required',
                    requiredEnv: `RUNTIME_PLUGINS=${runtimeEnvWith(pluginId)}`,
                    note:
                      'account created and code execution acknowledged, but the plugin code is NOT loaded yet — '
                      + `add \`${pluginId}\` to RUNTIME_PLUGINS and restart. Until then every request will report not_logged_in.`,
                  }),
              ...(codeLoaded
                ? {
                    nextAction: 'login_required',
                    loginEndpoint: `/api/v1/admin/plugins/${pluginId}/auth/start`,
                  }
                : {}),
              providers: summary.providers,
            }
          : {}),
        accountPk,
        accountKind: summary.executionModel,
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
      /**
       * 与 `enable` 一样要**先查运行时注册表**（D-31）。
       *
       * 只查声明式会让 `POST /plugins/autoclaw/disable` 恒 404 ——
       * 而列表里明明有它、也刚从这里启用过。启用能成、停用说不存在，
       * 是最容易让人怀疑"是不是点错了"的一种错位。
       */
      const rtEntry = opts.runtimeRegistry?.get(pluginId) ?? null;
      const summary = registry.summaries().find((s) => s.id === pluginId);
      if (!summary && !rtEntry) {
        return reply.code(404).send(errorBody(ERROR_CODES.NOT_FOUND, 'plugin not found', traceIdFor(req)));
      }

      /**
       * 运行时插件的"停用"无法只靠这里完成 —— 代码已经在进程里，
       * 停掉注册项也不会 unloading 已被闭包持有的实例。所以如实返回
       * `requiresRestart`，而不是假装停掉了：假装停用的后果是
       * 使用者以为撤销了执行权限，实际那段代码仍在跑。
       */
      const isRuntime = Boolean(rtEntry) && summary === undefined;
      if (!isRuntime) registry.disable(pluginId);

      const providerType = pluginProviderType(pluginId);
      const acc = (await listSuppliers(db)).find((s) => s.providerType === providerType);

      if (acc) {
        await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
      }

      return {
        pluginId,
        enabled: false,
        accountDisabled: Boolean(acc),
        ...(isRuntime ? { requiresRestart: true } : {}),
        /**
         * 明确说明绑定还在。使用者可能疑惑"停了为什么别名还列着它"——
         * 因为绑定是配置，不是运行时状态。请求时它会因为账户停用被跳过。
         */
        note: isRuntime
          ? 'account disabled immediately; plugin code stays loaded until restart — remove it from RUNTIME_PLUGINS to fully revoke'
          : 'existing alias bindings are kept but will be skipped at routing time',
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

  registerPluginLoginRoutes(app, {
    database: db,
    ...(opts.runtimeRegistry ? { runtimeRegistry: opts.runtimeRegistry } : {}),
    ...(opts.loginSessions ? { loginSessions: opts.loginSessions } : {}),
    guard,
  });
}

/**
 * 把 `id` 加进当前 `RUNTIME_PLUGINS`，返回可直接照抄的完整值。
 *
 * 为什么返回整个变量值而不是只返回 id：使用者要改的是**环境变量**，
 * 而它可能是逗号分隔的一串。只给 id 的话得自己拼、自己判断要不要加逗号，
 * 而这正是最容易出现 `autoclaw,,workbuddy` 或漏掉旧值的地方。
 *
 * 顺序保留已有项（人写的顺序通常有意义），新 id 追加到末尾。
 */
function runtimeEnvWith(id: string): string {
  const raw = process.env.RUNTIME_PLUGINS ?? '';
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.includes(id)) ids.push(id);
  return ids.join(',');
}

/**
 * 取运行时插件声明的第一个出站域名，拼成一个合法 URL。
 *
 * 账户行的 `openai_base_url` 是 NOT NULL 语义上的必需字段（候选展开会用
 * `if (!baseUrl) continue` 跳过空值账户），所以必须给一个**合法**占位。
 * 用插件自己声明的域名而不是编一个：万一某条路径真的用了它，
 * 请求仍落在插件声明过的范围内，不会意外打到一个无关的站点。
 */
function firstDeclaredHost(manifest: PluginManifest): string | null {
  const host = manifest.permissions.allowedOutboundHosts[0];
  return host ? `https://${host}` : null;
}
