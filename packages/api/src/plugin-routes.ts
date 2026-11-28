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
  type LoginSessionManager,
  type PluginRegistry,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import { changeSupplierStatus, listSuppliers } from '@airouter/admin';
import {
  listPluginRegistry,
  upsertPluginRegistry,
  type Database,
} from '@airouter/storage';
import { DEFAULT_PLUGIN_DIR } from '@airouter/plugins';
import { registerPluginLoginRoutes } from './plugin-login-routes';
import { registerPluginAccountRoutes } from './plugin-account-routes';
import { registerCheckinRoutes } from './plugin-checkin-routes';
import { registerPluginInstallRoutes } from './plugin-install-routes';
import { registerPluginMarketplaceRoutes } from './plugin-marketplace-routes';
import { registerPluginUninstallRoutes } from './plugin-uninstall-routes';
import { registerPluginUpdateRoutes } from './plugin-update-routes';
import { readValidatedManifest, runtimeRootOf } from './plugin-disk';
import { firstDeclaredHost, runtimeEnvWith } from './plugin-route-utils';
import { bootstrapPluginCatalog } from './plugin-catalog-bootstrap';
import { startPluginAutoRefresh } from './plugin-auto-refresh';
import { buildPluginListView, type PluginState } from './plugin-summary';
import type { HotLoadResult, PluginHotLoader } from './plugin-hot-load';
import { prepareEnableAccounts } from './plugin-enable-accounts';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

/**
 * 四维状态的类型与判定在 `plugin-summary.ts`。这里只 re-export 一次，
 * 因为 `PluginState` 是 `GET /plugins` 的契约字段，调用方（测试、前端）
 * 从 api 包里取它比深挖子模块更自然。
 */
export type { PluginState };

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
  /**
   * 插件根目录（安装/卸载落盘位置）。
   *
   * 必须与 `buildApp` 传给 `loadRuntimePluginsFromDir` 的是**同一个值** ——
   * 不一致的后果是"界面装到 A 目录、启动从 B 目录加载"，表现为
   * "装好了、重启了、还是没出现"，而两处代码各自看起来都对。
   */
  pluginDir?: string;
  /** 测试注入：在线市场不真联网（D-36） */
  marketplaceFetchImpl?: typeof fetch;
  /**
   * D-38 热加载器。不传时退回旧行为（启用后需重启），仅供未装配 database
   * 的极简 buildApp 调用；正常服务一定带它。
   */
  hotLoader?: PluginHotLoader;
}

export function registerPluginRoutes(app: FastifyInstance, opts: PluginRoutesOptions): void {
  const { database: db, registry } = opts;
  /**
   * 插件根目录的**单一来源**。
   *
   * 顶点处解一次默认值，下面三处（列表、安装路由、enable 的磁盘校验）全部用它 ——
   * 各写一遍 `opts.pluginDir ?? 'plugins'` 的后果是总有一天某一处忘了默认值，
   * 于是"装到 A 目录、从 B 目录读"，而三个文件各自看起来都对。
   */
  const pluginDir = opts.pluginDir ?? DEFAULT_PLUGIN_DIR;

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
   * 装配逻辑在 `plugin-summary.ts`（那里是 PRD §3.4 四维状态的唯一来源）。
   * 这个 handler 只负责守卫与转发 —— 800 行门禁之外，更重要的是
   * 列表口径这套组合逻辑值得被单独测，而不是每次都要起一个 app 打 HTTP。
   */
  app.get(`${P}/plugins`, (req, reply) =>
    guard(req, reply, async () =>
      buildPluginListView(db, registry, opts.runtimeRegistry ?? null, pluginDir),
    ),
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
      const declarativeSummary = registry.summaries().find((s) => s.id === pluginId) ?? null;

      /**
       * ── 运行时插件必须先有**磁盘上的清单**（GAP-01）──
       *
       * 「启用」的语义是"我同意执行这份代码"。磁盘上没有目录时**不存在
       * 可授权的代码**，此时授权一个空身份只会在库里留下一行
       * `enabled=true` 和一个 active 账户 —— 而那个账户会被候选展开选中，
       * 投递时报 `plugin_not_loaded`，使用者看到的是一次没有原因的上游失败。
       * 更糟的是它无法在界面上清理：重启后该插件不在列表里（注册表由磁盘扫出），
       * 于是那条库行与账户对使用者彻底不可见。
       *
       * 判定放在**查注册表之前**，因为这一条要同时挡住两种入口：
       *   · 卸载后 entry 仍在（REQ-14 刻意保留）→ 误点「启用」
       *   · 手工 `rm -rf` 掉了目录但进程还没重启 → entry 也是旧的
       */
      if (!declarativeSummary) {
        const disk = await readValidatedManifest(runtimeRootOf(pluginDir), pluginId);
        if (!disk.ok && disk.reason === 'install_missing_on_disk') {
          /**
           * ── 「从来没听说过」与「认识但文件没了」必须分开 ──
           *
           * 只看磁盘会把这句都判成 400：`GET /plugins/nonexistent/enable`
           * 与"卸载后误点启用"在磁盘上完全一样（都没目录）。但两者对使用者
           * 的意思差得很远：前者是自己拼错了 id（该 404，说"没这个插件"），
           * 后者是一个真实存在过、现在残留着库记录或内存 entry 的东西
           * （该 400，说"目录没了，请重装或卸载清理"）。
           *
           * 判据用"注册表里有 entry 或库里有行"——这两处任意一处有记录，
           * 就说明这个 id 曾经被安装/启用过。**不使用 fallthrough 让后面报 404**，
           * 因为后面那句 404 的文案是 "plugin not found"，对"文件被手工删了"
           * 这个场景会把人引向"是不是 id 打错了"。
           */
          const hasRecord = Boolean(rtEntry)
            || (await listPluginRegistry(db)).some((r) => r.pluginId === pluginId);
          if (!hasRecord) {
            /* 完全未知的 id：交给下面的统一 404，文案是"插件不存在" */
            return reply.code(404).send(errorBody(
              ERROR_CODES.NOT_FOUND, 'plugin not found', traceIdFor(req),
            ));
          }
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST,
            `无法启用 "${pluginId}"：磁盘上没有 plugins/runtime/${pluginId}/manifest.json。`
              + '目录不存在意味着不存在可授权的代码 —— 请重新安装后再启用，'
              + '或在本页「卸载」把残留的库记录与账户清理掉',
            traceIdFor(req),
            { reason: 'install_missing_on_disk', pluginId },
          ));
        }
        if (!disk.ok) {
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST,
            `无法启用 "${pluginId}"：磁盘清单不可用（${disk.reason}）。请覆盖安装一份合法清单后重试`,
            traceIdFor(req),
            { reason: disk.reason, pluginId },
          ));
        }
        /**
         * 磁盘上有、注册表里没有 → 启动之后才装的插件（GAP-03）。
         *
         * 用磁盘清单现补一个 entry。**这里不 import 代码**：加载发生在授权
         * 写库之后的 `hotLoader.ensureLoaded`（D-38），它要核对 DB 授权与
         * 代码指纹，不能在一个"读-判断"动作里顺手执行第三方代码。
         * 补的 entry 是 `plugin: null` / `skipped_not_enabled`，语义正是
         * "还没进过启动加载"；热加载成功后会被替换成 `loaded`。
         *
         * `!rtEntry` 这个条件是必须的：entry 已存在时**绝不能覆盖**。
         * 覆盖会把 `plugin` 从已加载的实例改成 null —— 于是"启用一个正在运行的
         * 插件"会把它的代码引用丢掉，`codeLoaded` 变 false、登录面板报"未加载"，
         * 而进程里那段代码其实还在跑。一个纯粹的读-判断动作不该改动运行时状态。
         */
        if (!rtEntry) {
          opts.runtimeRegistry?.set({
            id: pluginId,
            manifest: disk.manifest,
            plugin: null,
            error: 'not loaded yet (installed after startup; restart to load)',
            providers: [...(disk.manifest.runtime?.providers ?? [])],
            loadOutcome: 'skipped_not_enabled',
          });
        }
      }

      const rtEntryAfter = opts.runtimeRegistry?.get(pluginId) ?? rtEntry;
      const summary = declarativeSummary
        ?? (rtEntryAfter
          ? {
              id: rtEntryAfter.id,
              version: rtEntryAfter.manifest.version,
              enabled: rtEntryAfter.plugin !== null,
              protocols: [...rtEntryAfter.manifest.protocols],
              permissions: {
                readablePaths: [...rtEntryAfter.manifest.permissions.readablePaths],
                allowedOutboundHosts: [...rtEntryAfter.manifest.permissions.allowedOutboundHosts],
                mayDecryptSecrets: rtEntryAfter.manifest.permissions.mayDecryptSecrets,
                mayReadSystemCredentials: rtEntryAfter.manifest.permissions.mayReadSystemCredentials,
              },
              fingerprint: null,
              autoDiscovery: false as const,
              executionModel: 'runtime' as const,
              providers: [...rtEntryAfter.providers],
              loginHints: [...(rtEntryAfter.manifest.runtime?.loginHints ?? [])],
              pinnedSha256: rtEntryAfter.manifest.runtime?.sha256 ?? null,
            }
          : null);

      if (!summary) {
        return reply.code(404).send(errorBody(ERROR_CODES.NOT_FOUND, 'plugin not found', traceIdFor(req)));
      }

      /**
       * 运行时插件的"启用"有两层含义：
       *   ① 声明同意执行代码（`acknowledgedCode`）—— 闸门③，本次请求完成
       *   ② 代码已加载 —— D-38 起由 `hotLoader` 在授权写库后就地完成
       *
       * 只有「同 id 已有代码实例」的覆盖安装无法就地替换（Node 不能 unloading
       * ESM），那时才如实回 `requiresRestart`。不再一律要求重启。
       */
      if (summary.executionModel === 'runtime' && !rtEntryAfter) {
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
        ? rtEntryAfter?.manifest ?? null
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
            /** 占位，真实值在热加载之后补（见 `modelsAvailable` 那段） */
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

      /**
       * ── 账户由使用者决定，启用只刷新（D-43）──
       * 规则与理由见 `plugin-enable-accounts.ts` 头注释。这里只负责调用。
       */
      const prepared = await prepareEnableAccounts({
        db,
        pluginId,
        providerType,
        isRuntime,
        baseUrl: m.baseUrl,
        protocol: m.protocol,
        authStyle: m.authStyle,
        token: m.token,
      });
      const accountPk = prepared.accountPk;
      /** 零账号时下一步不是"登录"—— 没有账号就没有可登录的对象 */
      const zeroAccounts = !prepared.hasAccounts;

      /**
       * ── REQ-11：通过闸门后写库，授权源从此在数据库 ──
       *
       * 只在运行时插件上写：声明式插件的启用是纯内存态（读文件即生效），
       * 给它写一行 `plugin_registry` 会让启动求解把声明式 id 也当成
       * "要加载的运行时插件"，然后 warn 一句"磁盘没有目录"。
       *
       * `fingerprint` 取**入口 sha256 前 16 位**（§8-1 拍板），与运行时
       * `manifest.runtime.sha256` 同源，因此启动时可以直接前缀比对（REQ-21）。
       */
      if (summary.executionModel === 'runtime' && enabled) {
        try {
          await upsertPluginRegistry(db, {
            pluginId,
            version: enabled.version,
            permissions: {
              readablePaths: [...enabled.permissions.readablePaths],
              allowedOutboundHosts: [...enabled.permissions.allowedOutboundHosts],
              mayDecryptSecrets: enabled.permissions.mayDecryptSecrets,
              mayReadSystemCredentials: enabled.permissions.mayReadSystemCredentials,
            },
            enabled: true,
            fingerprint: (enabled.runtime?.sha256 ?? '').slice(0, 16) || null,
            enabledAt: new Date(),
          });
        } catch (err) {
          /**
           * 写库失败要**回滚本请求已做的副作用**，否则库里说没授权、
           * 内存里账户却是 active 的 —— 下一次请求照样会被选路打过去，
           * 而界面（读库）显示"未启用"。
           */
          req.log.error({ error: (err as Error).message }, '[plugins] enable registry write failed');
          if (summary.executionModel !== 'runtime') registry.disable(pluginId);
          /**
           * 只回滚**本次真的动过**的账户。
           * D-43 之后运行时插件启用时可能一个账户都没有（建账号交给使用者），
           * `accountPk` 是空串；拿空串去 changeSupplierStatus 会更新 0 行，
           * 看着无害，但一旦将来它变成抛错就会把原始错误顶掉。
           */
          if (accountPk) {
            await changeSupplierStatus(db, accountPk, { status: 'disabled' }).catch(() => {});
          }
          return reply.code(500).send(errorBody(
            ERROR_CODES.INTERNAL_ERROR,
            '授权已校验但写入 plugin_registry 失败，已回滚账户状态；请重试',
            traceIdFor(req),
            { reason: 'registry_write_failed', pluginId },
          ));
        }
      }

      /**
       * ── D-38：授权写库之后，立刻把代码补加载进进程 ──
       *
       * 顺序不能反：热加载器只认 `plugin_registry.enabled=true`，先加载会
       * 因为"未授权"拒绝。这里失败不回滚启用 —— 授权与账户都是有效状态，
       * 只是代码暂缺，界面会如实显示待重启；把整次启用回滚掉反而让使用者
       * 连"为什么没生效"都看不到。
       */
      let hot: HotLoadResult | null = null;
      if (summary.executionModel === 'runtime' && opts.hotLoader) {
        hot = await opts.hotLoader.ensureLoaded(pluginId);
        if (!hot.ok) {
          req.log.warn(
            { pluginId, status: hot.status, reason: hot.reason },
            '[plugins] 启用后热加载未成功，插件保持待重启状态',
          );
        }
      }
      /** 热加载可能刚改过注册表，必须重取，不能用 239 行那份快照 */
      const rtNow = opts.runtimeRegistry?.get(pluginId) ?? rtEntryAfter;

      /**
       * ── `enabled` 必须反映**代码是否真的在进程里**，不是"接口调成功了" ──
       *
       * 原先这里恒定返回 `enabled: true`，而代码没加载时 `rtEntry.plugin` 仍是
       * `null`。实测后果：POST /enable → {"enabled": true}，随后 GET /plugins
       * 说 enabled:false、POST /auth/start 直接 404 —— 使用者看到"启用成功"
       * 然后登录失败，且不知道差在哪。
       *
       * D-38 之后主路径是热加载成功，`codeLoaded` 当场为真；只有覆盖安装
       * （同 id 已有代码实例）、磁盘清单损坏或指纹不符时才落到 requiresRestart。
       */
      const codeLoaded = summary.executionModel === 'runtime'
        ? rtNow?.plugin !== null && rtNow?.plugin !== undefined && (hot ? hot.ok : true)
        : true;

      /**
       * ── 启用后顺带把模型目录建起来（D-52）──
       *
       * 实现与理由见 `plugin-catalog-bootstrap.ts`。一句话：目录的唯一写入点是
       * `POST /model-catalog/refresh`，启用不触发它，所以刚装好的插件目录是空的，
       * 而界面上没有任何地方提示"点一下刷新"。插件路径不发外呼，可以安全地放这里。
       */
      const catalog = await bootstrapPluginCatalog({
        db,
        pluginId,
        runtimeRegistry: opts.runtimeRegistry ?? null,
        providers: summary.providers,
        codeLoaded,
        isRuntime,
        declaredModelIds: m.modelIds,
      });

      return {
        pluginId,
        enabled: codeLoaded,
        ...(summary.executionModel === 'runtime'
          ? {
              acknowledged: true,
              ...(hot ? { hotLoad: hot.status } : {}),
              ...(codeLoaded
                ? {}
                : {
                    requiresRestart: true,
                    nextAction: 'restart_required',
                    /**
                     * ── 这里的措辞改过，因为授权源搬家了 ──
                     *
                     * 原先给出 `RUNTIME_PLUGINS=<id>` 作为"必须做"的一步。
                     * REQ-10 之后数据库才是权威，改环境变量对加载决策
                     * **毫无作用**（顶多污染 `shadowed` 那一支），
                     * 照着做是纯无用功 —— 而且会让人以为"配了却没生效"。
                     *
                     * 所以：重启指引是主体，`RUNTIME_PLUGINS` 降级为可选。
                     */
                    requiredEnv: `RUNTIME_PLUGINS=${runtimeEnvWith(pluginId)}`,
                    requiredEnvOptional: true,
                    note:
                      '已记录执行授权并建好账户，但插件代码**还没有加载** —— 现在登录会失败。'
                      + (hot?.ok === false
                        ? ` 本次即时加载未成功（${hot.status}：${hot.reason ?? '未知原因'}）。`
                        : '')
                      + ' 常见原因是覆盖安装了已驻留的旧代码（Node 无法卸下已载入的模块）；'
                      + ' 重启服务后会自动加载新版本（授权已写进数据库，无需修改 RUNTIME_PLUGINS）。'
                      + ` \`RUNTIME_PLUGINS=${runtimeEnvWith(pluginId)}\` 仅在你不使用界面时需要，属可选兼容层。`,
                    ...(hot?.ok === false ? { hotLoadReason: hot.reason ?? null } : {}),
                  }),
              ...(codeLoaded
                ? {
                    /**
                     * ── 零账号时不能指去"登录"（D-43）──
                     *
                     * 登录是账号上的动作。一个账号都没有时，`login_required`
                     * 指向的 `/auth/start` 没有槽位可写，界面也只能给他一个
                     * 空列表。这里改成 `create_account`，并说明要选通道。
                     */
                    ...(zeroAccounts && isRuntime
                      ? {
                          nextAction: 'create_account' as const,
                          createAccountEndpoint: `/api/v1/admin/plugins/${pluginId}/accounts`,
                          note: '已启用并加载代码，但还没有任何账号。账号是登录的容器 —— '
                            + '请新增一个账号并选择要用的通道（本插件声明了 '
                            + `${summary.providers.join(' / ') || '未知通道'}），再对它发起登录。`,
                        }
                      : {
                          nextAction: 'login_required' as const,
                          loginEndpoint: `/api/v1/admin/plugins/${pluginId}/auth/start`,
                        }),
                  }
                : {}),
              providers: summary.providers,
            }
          : {}),
        accountPk,
        accountKind: summary.executionModel,
        protocol: m.protocol,
        /**
         * ── 这里要填插件声明的模型，不能是空数组（D-52）──
         *
         * 原先运行时插件走的是 `modelIds: []`，于是响应长这样：
         *   `modelsAvailable: []` + `nextStep: '去建别名绑定这些模型'`
         * —— 让人去绑一堆不存在的模型。
         *
         * 实际影响在界面：模型目录是**按需刷新**的
         * （`POST /model-catalog/refresh` 是唯一写入点，启用不会触发它），
         * 所以插件刚装好 / 刚启用时目录必然为空。两名使用者都会卡住：
         * 「智能路由」添加候选拿不到模型、「模型目录」页一片空白 ——
         * 看到的是"装好了、启用了、但没有模型"，而真实待办只是"点一下刷新"。
         *
         * D-69 之后这里与目录刷新走同一条路径：先取 `config()` 静态清单，
         * 再交给插件的 `models()` 用账户凭据增强为实时列表。没有凭据时
         * 自然回退静态表，所以"刚启用还没登录"照样能报出可用模型。
         * 取第一个 provider：启用时只建了一个账户，多 provider 的插件
         * 由用户之后按通道建账号，那个通道的目录刷新会各自走一遍。
         */
        modelsAvailable: catalog.modelIds,
        /** 目录是否已随启用建好；false 时界面该提示"去点一次刷新" */
        catalogReady: catalog.catalogReady,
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

      /* D-37：该插件下的**每一个**账号都要停，只停第一个会留一条活的候选 */
      const providerType = pluginProviderType(pluginId);
      const accounts = (await listSuppliers(db)).filter((s) => s.providerType === providerType);
      for (const acc of accounts) {
        await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
      }

      /**
       * ── REQ-11 对称：停用也要写库 ──
       *
       * 只停账户不写库的后果是"撤销是假的"：库里 `enabled` 仍是 true，
       * 下次启动照样加载代码 —— 而界面读库，会显示插件仍处于授权状态。
       *
       * 写库失败不阻断响应：账户已经停用（数据面立即生效），而库里的
       * `enabled=true` 会让代码在下次启动时被加载 —— 这个后果必须说出来，
       * 不能当成"停用成功"。所以 `registryWriteFailed` 如实回传。
       */
      let registryWriteFailed = false;
      if (isRuntime) {
        try {
          const existingRow = (await listPluginRegistry(db)).find((r) => r.pluginId === pluginId);
          await upsertPluginRegistry(db, {
            pluginId,
            version: existingRow?.version ?? '1.0.0',
            permissions: existingRow?.permissions ?? {},
            enabled: false,
            fingerprint: existingRow?.fingerprint ?? null,
            enabledAt: null,
          });
        } catch (err) {
          registryWriteFailed = true;
          req.log.error(
            { error: (err as Error).message, pluginId },
            '[plugins] disable registry write failed — 代码会在下次启动时仍被加载',
          );
        }
      }

      return {
        pluginId,
        enabled: false,
        authorized: false,
        accountDisabled: accounts.length > 0,
        ...(isRuntime ? { requiresRestart: true } : {}),
        ...(registryWriteFailed ? { registryWriteFailed: true } : {}),
        /**
         * 明确说明绑定还在。使用者可能疑惑"停了为什么别名还列着它"——
         * 因为绑定是配置，不是运行时状态。请求时它会因为账户停用被跳过。
         */
        note: registryWriteFailed
          ? '账户已停用，但写入数据库失败 —— 重启后代码仍会被加载，请重试停用'
          : isRuntime
            ? '账户已立即停用并从候选移除；插件代码仍在内存中，真正撤销执行权限需要重启'
            : '对应账户已停用；已有别名绑定保留，路由时会被跳过',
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
    ...(opts.hotLoader ? { hotLoader: opts.hotLoader } : {}),
    guard,
  });

  /* D-37：账号的增删改查与启用/停用共享同一份 guard / db / 插件目录 */
  registerPluginAccountRoutes(app, {
    database: db,
    pluginDir,
    ...(opts.runtimeRegistry ? { runtimeRegistry: opts.runtimeRegistry } : {}),
    ...(opts.hotLoader ? { hotLoader: opts.hotLoader } : {}),
    guard,
  });

  /* 每日签到（D-65）。共用 runtimeRegistry：另建实例会"只签了部分号"。缺则不挂载 */
  if (opts.runtimeRegistry) {
    registerCheckinRoutes(app, {
      database: db,
      runtimeRegistry: opts.runtimeRegistry,
      guard,
    });
  }
  /** 后台按到期时间主动续期，不等请求触发；onClose 自动停表 */
  if (opts.runtimeRegistry) startPluginAutoRefresh(app, db, opts.runtimeRegistry);

  /**
   * 安装 / 卸载（REQ-01 ~ REQ-22）。挂这里而不是 app.ts，是因为它与
   * 启用/停用共享同一份 `database` / `runtimeRegistry` / `guard` ——
   * 单独装配会构造出两个内存态实例，表现成"卸载了但列表还在"。
   * 缺 `runtimeRegistry` 则不挂载：安装要写 `markUninstalled`、列表要
   * 读 `present`，缺了只能假装成功。
   */
  if (opts.runtimeRegistry && opts.loginSessions) {
    registerPluginInstallRoutes(app, {
      database: db,
      pluginDir,
      runtimeRegistry: opts.runtimeRegistry,
      loginSessions: opts.loginSessions,
      guard,
    });
    /* 卸载（D-68 拆出）。共用同一个 runtimeRegistry：卸载要 markUninstalled */
    registerPluginUninstallRoutes(app, {
      database: db,
      pluginDir,
      runtimeRegistry: opts.runtimeRegistry,
      loginSessions: opts.loginSessions,
      guard,
    });
    /**
     * 在线市场（D-36）。挂这里是为了共用 `pluginDir` 与 `guard` ——
     * 「已安装」标记读的就是安装落盘的那个目录，两处各解一次默认值
     * 会给出错误的 installed 状态。
     */
    registerPluginMarketplaceRoutes(app, {
      pluginDir,
      guard,
      enabled: process.env.AIROUTER_PLUGIN_MARKETPLACE !== 'off',
      ...(opts.marketplaceFetchImpl ? { fetchImpl: opts.marketplaceFetchImpl } : {}),
    });
    /* 更新检查（D-62）。共用 pluginDir：另解一次默认值会对空目录报"全部最新" */
    registerPluginUpdateRoutes(app, {
      pluginDir,
      guard,
      database: db,
      enabled: process.env.AIROUTER_PLUGIN_MARKETPLACE !== 'off',
      ...(opts.marketplaceFetchImpl ? { fetchImpl: opts.marketplaceFetchImpl } : {}),
    });
  }
}
