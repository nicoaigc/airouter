/**
 * 运行时插件 · 登录端点（D-31）。
 *
 * ── 为什么单独一个文件 ──
 * 这一段解决的是"插件装上、启用、但用不了" —— 因为 OAuth 凭据还没拿到。
 * 声明式插件是"读本机已有的 token"，运行时插件是"现场走一遍登录"，
 * 后者必须有端点驱动，否则只能靠脚本 curl。
 *
 * 从 `plugin-routes.ts` 拆出来有两个原因：
 *  ① 那个文件已经贴着 800 行门禁（加几个字段就超），
 *     而这段和"启用/停用/账户"是**不同的关注点**，本就该分开；
 *  ② 登录相关的端点数量（5 个）与启用相关（3 个）相当，
 *     混在一起会让"改了登录要连带读一遍启用逻辑"。
 *
 * ── 一条贯穿始终的约束：token 永不出现在响应里 ──
 * 所有端点只回摘要（hasAccess / expiresAt / accountId）。
 * 一旦某个端点回显明文，token 就会出现在浏览器、日志、Network 面板里，
 * 而且它是"看起来正常"的那种泄漏 —— 功能照样能用，没人会察觉。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import { LoginSessionManager, type RuntimePluginRegistry } from '@airouter/plugins';
import {
  DEFAULT_PLUGIN_SLOT,
  PLUGIN_SLOT_RE,
  clearPluginCredential,
  listAllPluginCredentials,
  listPluginCredentials,
  setPluginCredential,
  type Database,
} from '@airouter/storage';
import { traceIdFor } from './trace';
import { pluginSlotContext } from './plugin-slot-context';
import { refreshCapable } from './plugin-refresh-capability';
import type { PluginHotLoader } from './plugin-hot-load';

/** 管理面前缀（与 plugin-routes.ts 保持一致） */
const P = '/api/v1/admin';

export interface PluginLoginRoutesOptions {
  database: Database;
  /**
   * 运行时插件注册表。不传时登录端点一律返回 503
   * `runtime_plugins_unavailable` —— 明确说"这个能力没装配"，
   * 而不是 404 让人以为路由写错了。
   */
  runtimeRegistry?: RuntimePluginRegistry;
  /** 登录会话管理器（进程内）；不传则每进程一个 */
  loginSessions?: LoginSessionManager;
  /**
   * D-38：打开登录面板/发起登录前，先把**已授权但没进进程**的插件补加载。
   * 这正是 "装完插件新增账号却登不上" 的自愈点：没有它，methods 恒为空、
   * auth/start 恒 404，而界面只显示一个灰按钮，看不出差在重启。
   */
  hotLoader?: PluginHotLoader;
  /**
   * 统一错误包装器，由 `plugin-routes.ts` 传入。
   *
   * 复用而不是各写一份：两份实现的差异会表现为"某些端点的异常
   * 回 traceId、另一些不回"，而排障时 traceId 恰恰是最先要找的东西。
   */
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
}

export function registerPluginLoginRoutes(
  app: FastifyInstance,
  opts: PluginLoginRoutesOptions,
): LoginSessionManager {
  const { database: db, guard } = opts;
  const runtime = opts.runtimeRegistry;
  const sessions = opts.loginSessions ?? new LoginSessionManager();

  const noRuntime = (req: FastifyRequest, reply: FastifyReply) =>
    reply.code(503).send(errorBody(
      ERROR_CODES.STORAGE_UNAVAILABLE,
      'runtime plugin support is not wired in this build',
      traceIdFor(req),
    ));

  /**
   * 某插件的登录方式与当前凭据状态。
   *
   * 一次返回"能怎么登"和"现在是什么状态"：分成两个端点会让前端
   * 必须串行请求，且登录成功后要记得再查一次状态 —— 而漏查的表现是
   * "登录成功了页面还显示未登录"。
   */
  app.get<{ Params: { id: string } }>(`${P}/plugins/:id/auth`, (req, reply) =>
    guard(req, reply, async () => {
      if (!runtime) return noRuntime(req, reply);
      const pluginId = req.params.id;
      /**
       * D-38 自愈：只加载「DB 已授权 + 指纹未变 + 代码从未进过进程」的插件。
       * 失败不改写注册表，原因单独回给前端，避免把"待重启"误标成"加载失败"。
       */
      const hot = opts.hotLoader ? await opts.hotLoader.ensureLoaded(pluginId) : null;
      const entry = runtime.get(pluginId);
      if (!entry) {
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, 'runtime plugin not found', traceIdFor(req)),
        );
      }

      const creds = await listPluginCredentials(db, pluginId);
      const hotInfo = hot && !hot.ok
        ? { hotLoad: hot.status, hotLoadReason: hot.reason ?? null }
        : {};

      /**
       * 插件代码没加载成功时，仍然把**声明**的登录方式返回出去 ——
       * 让使用者能看到"这个插件本来会要求手机号"，同时带上加载错误。
       * 只回错误码会让"为什么登录按钮是灰的"无从判断。
       */
      if (!entry.plugin) {
        return {
          pluginId,
          loaded: false,
          loadError: entry.error,
          declaredProviders: entry.providers,
          methods: [],
          credentials: creds,
          ...hotInfo,
        };
      }

      const methods = entry.providers.map((provider) => ({
        provider,
        methods: LoginSessionManager.methodsOf(entry.plugin!, provider).map((m, i) => ({
          index: i,
          label: m.label ?? `method #${i}`,
          type: m.type ?? 'oauth',
          prompts: m.prompts ?? [],
        })),
      }));

      /**
       * ── 名字对不上：必须说出来，否则界面只是一片空（D-51）──
       *
       * `methods` 全空有两种完全不同的原因：插件真的没提供登录方式，
       * 或者**清单里的 provider 名和插件自己注册的不是同一个词**
       * （`work-buddy` vs `workbuddy`）。后者会被 `pickPluginExports` 的
       * 宽松匹配救活 —— 插件"加载成功"，只有登录抽屉是空的。
       *
       * 不把这件事标出来，使用者只能看到"没有可用的登录方式"然后无从下手：
       * 插件是启用状态、加载没有报错、账号也在，凭什么不能登录？
       * 真实修法是改清单（或重装一份 providers 正确的），这句话必须由服务端给出。
       */
      const mismatch = entry.plugin.providerMismatch.length > 0
        ? {
            providerMismatch: entry.plugin.providerMismatch,
            providerMismatchHint:
              '清单声明的 provider 与插件实际注册的不一致（'
              + entry.plugin.providerMismatch
                .map((m) => `清单是 ${m.declared}，插件注册的是 ${m.actual.join('/')}`)
                .join('；')
              + '）。插件能加载，但登录方式按严格相等匹配，所以这里是空的。'
              + '修法：用「在线市场」重装这个插件（清单会按源码重新推断），或手工改 manifest 的 runtime.providers 后重启服务。',
          }
        : {};

      return {
        pluginId,
        loaded: true,
        loadError: null,
        declaredProviders: entry.providers,
        methods,
        ...mismatch,
        /** 只回摘要，**不含 token**（本文件头注释已说明理由） */
        credentials: creds,
        ...hotInfo,
      };
    })
  );

  /**
   * 发起登录。
   *
   * 返回 `sessionId` 后由前端轮询 `GET /plugins/:id/auth/sessions/:sid`：
   * 手机验证码流程要等用户输码，OAuth 流程要等浏览器回跳，
   * 两者都不是一次请求能完成的。
   */
  app.post<{
    Params: { id: string };
    Body: {
      provider?: string; methodIndex?: number; inputs?: Record<string, unknown>;
      /** 目标账号槽位（D-37）；省略 = default（重新登录单账号） */
      slot?: string;
    };
  }>(`${P}/plugins/:id/auth/start`, (req, reply) =>
    guard(req, reply, async () => {
      if (!runtime) return noRuntime(req, reply);
      const pluginId = req.params.id;
      /** D-38：GET 面板已经自愈过一次，这里再兜底（可能跳过面板直接发起登录） */
      if (opts.hotLoader) await opts.hotLoader.ensureLoaded(pluginId);
      const entry = runtime.get(pluginId);
      if (!entry || !entry.plugin) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND,
          entry ? `runtime plugin not loaded: ${entry.error ?? 'unknown'}` : 'runtime plugin not found',
          traceIdFor(req),
        ));
      }

      const provider = req.body?.provider ?? entry.providers[0];
      if (!provider) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, 'plugin declares no provider', traceIdFor(req),
        ));
      }
      /**
       * provider 必须是清单声明过的。
       * 不校验会让调用方用任意字符串去碰插件的 auth.provider 匹配，
       * 匹配不上时的报错是"login method not available"，与"这个插件
       * 根本不支持该 provider"完全是两件事。
       */
      if (!entry.providers.includes(provider)) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `provider "${provider}" is not declared by this plugin`,
          traceIdFor(req),
          { declaredProviders: entry.providers },
        ));
      }

      /**
       * 目标账号槽位（D-37）。
       *
       * 只验形状、**不查账户是否存在**：单账号时代的调用点（含既有测试）
       * 允许"插件加载了但还没启用/没建账户"就先登录，凭据照样先落库。
       * 新账号的创建由 `POST /plugins/:id/accounts` 负责，它保证账户与
       * 槽位成对出现；这里再查一次只会把那条老路径挡掉。
       *
       * 形状必须收紧：slot 会进 SQL 唯一键与响应体，放任任意字符串
       * 等于让调用方制造出界面上看不到、也删不掉的凭据行。
       */
      const slot = typeof req.body?.slot === 'string' && req.body.slot.length > 0
        ? req.body.slot
        : DEFAULT_PLUGIN_SLOT;
      if (!PLUGIN_SLOT_RE.test(slot)) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, 'invalid plugin account slot', traceIdFor(req),
        ));
      }

      /**
       * 先在闭包外取好已收窄的插件实例：TypeScript 不会把
       * `entry.plugin !== null` 的收窄带进 lambda（回调可能延后执行，
       * 而 entry 是可变对象），在闭包里直接读会报 `| null`。
       */
      const plugin = entry.plugin;
      const started = await pluginSlotContext.run(slot, () => sessions.start(
        plugin,
        provider,
        req.body?.methodIndex ?? 0,
        req.body?.inputs ?? {},
        slot,
      ));

      if (!started.ok) {
        /**
         * 插件用 throw 表达输入错误（"请输入 11 位手机号"）。
         * 映射成 **400 + 插件原文**，不是 500。
         *
         * 这条如果用通用错误处理器兜底，使用者只会看到 "internal error"，
         * 而真实原因就在抛出的消息里 —— 白白多排查一轮。
         */
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, started.reason, traceIdFor(req),
        ));
      }

      /**
       * ── `start` 直接 success 时也必须落库（`api` 型插件的唯一路径）──
       *
       * 落库原先只发生在 poll 端点里（「成功时顺手落库」），那对
       * `oauth` / `code` 型是够的：它们 start 只会返回 `pending` /
       * `awaiting_input`，前端必然轮询，poll 那一趟就把凭据写进去了。
       *
       * 但 `api` 型（粘贴 key / 长期 token）的 `authorize` **同步**返回
       * `{ type: 'success' }`，于是 `started.view.state === 'success'`。
       * 前端在 `startLogin` 里看到 success 就直接
       * 「toast → emit('changed') → load()」，**不启动轮询** ——
       * 所以 poll 端点永远不会被调用，凭据永远不会落库。
       *
       * 表现是：界面提示「登录成功」，回到账号列表仍然「未登录」。
       * 这个 bug 只影响 api 型插件，oauth 型的登录流程看起来完全正常，
       * 因此很容易被当成"插件自己的问题"去查。
       *
       * 立即落库也顺手去掉了一个隐含假设：会话内存里的凭据必须
       * 活到前端来 poll 为止（进程重启就丢）。
       */
      if (started.view.state === 'success') {
        /**
         * 与 poll 端点同一条路径、同一个 `consumeAuth`。
         * 它会把 `rec.auth` 置空，所以紧接着的 poll 再取是 null，
         * **不会写第二遍** —— 幂等性由会话层保证，这里不需要额外去重。
         */
        const auth = sessions.consumeAuth(started.view.sessionId);
        if (auth) {
          await persistLoginAuth(db, started.view.pluginId, started.view.provider, started.view.slot, auth);
        }
      }

      return started.view;
    })
  );

  /** 轮询登录会话状态。成功时**顺手落库**，让凭据尽早可用 */
  app.get<{ Params: { id: string; sid: string } }>(
    `${P}/plugins/:id/auth/sessions/:sid`,
    (req, reply) => guard(req, reply, async () => {
      if (!runtime) return noRuntime(req, reply);
      const view = sessions.get(req.params.sid);
      if (!view) {
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, 'login session not found or already cleaned up', traceIdFor(req)),
        );
      }
      if (view.pluginId !== req.params.id) {
        /* 会话与路径插件不符 → 当作不存在，不泄漏"这个 sid 属于别的插件" */
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, 'login session not found', traceIdFor(req)),
        );
      }

      if (view.state === 'success') {
        const auth = sessions.consumeAuth(req.params.sid);
        if (auth) await persistLoginAuth(db, view.pluginId, view.provider, view.slot, auth);
        /**
         * `consumeAuth` 取走凭据后会话里不再有 token，
         * 后续轮询仍能读到 success（前端不必在成功瞬间停止轮询），
         * 但拿不到第二次明文。
         */
      }

      return view;
    })
  );

  /** 提交验证码（`code` 型流程） */
  app.post<{ Params: { id: string; sid: string }; Body: { code?: string } }>(
    `${P}/plugins/:id/auth/sessions/:sid/code`,
    (req, reply) => guard(req, reply, async () => {
      if (!runtime) return noRuntime(req, reply);
      const code = String(req.body?.code ?? '').trim();
      if (!code) {
        return reply.code(400).send(
          errorBody(ERROR_CODES.INVALID_REQUEST, '`code` is required', traceIdFor(req)),
        );
      }

      /**
       * 插件的 callback 会调 `client.auth.set` 回写凭据，那条路径靠
       * 异步上下文判断目标账号槽位 —— 不包这一层，给账号 B 登录会
       * 把 token 写进 default，把账号 A 挤下线（D-37）。
       */
      const running = sessions.get(req.params.sid);
      const result = await pluginSlotContext.run(
        running?.slot ?? DEFAULT_PLUGIN_SLOT,
        () => sessions.submitCode(req.params.sid, code),
      );
      if (!result.ok && !result.view) {
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, result.reason, traceIdFor(req)),
        );
      }

      const view = result.view!;
      if (view.state === 'success') {
        const auth = sessions.consumeAuth(req.params.sid);
        if (auth) await persistLoginAuth(db, view.pluginId, view.provider, view.slot, auth);
      }
      return view;
    })
  );

  /**
   * 登出（清掉凭据）。
   *
   * 只删凭据、**不动账户与绑定**：账户还在，别名还指着它，
   * 只是没有 token 可用 → 候选会被跳过并如实报 `not_logged_in`。
   * 反过来（顺手删账户）会级联删掉绑定，重新登录后要重建路由，
   * 那是把"暂时不可用"升级成"配置丢失"。
   *
   * D-37：带 `slot` 时**只登出那一个账号**。不带 slot 时保持老语义
   * （清掉指定 provider / 整个插件的全部凭据），供卸载与"全部退出"用。
   */
  app.delete<{ Params: { id: string }; Querystring: { provider?: string; slot?: string } }>(
    `${P}/plugins/:id/auth`,
    (req, reply) => guard(req, reply, async () => {
      if (!runtime) return noRuntime(req, reply);
      const pluginId = req.params.id;
      const entry = runtime.get(pluginId);
      if (!entry) {
        return reply.code(404).send(
          errorBody(ERROR_CODES.NOT_FOUND, 'runtime plugin not found', traceIdFor(req)),
        );
      }

      const provider = req.query.provider;
      const slot = req.query.slot;
      if (slot && !PLUGIN_SLOT_RE.test(slot)) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, 'invalid plugin account slot', traceIdFor(req),
        ));
      }
      if (provider) {
        const n = await clearPluginCredential(db, pluginId, provider, slot);
        return { pluginId, provider, slot: slot ?? null, cleared: n };
      }

      /* 不指定 provider 时清掉该插件的全部（按 slot 收敛到一个账号） */
      let cleared = 0;
      for (const p of entry.providers) {
        cleared += await clearPluginCredential(db, pluginId, p, slot);
      }
      return { pluginId, provider: null, slot: slot ?? null, cleared };
    })
  );

  /** 当前全部运行时插件的凭据状态（登录抽屉用，不含 token） */
  app.get(`${P}/plugin-credentials`, (req, reply) =>
    guard(req, reply, async () => ({
      data: (await listAllPluginCredentials(db)).map((c) => ({
        ...c,
        /**
         * 有 refresh token 不等于续得回来：插件没实现 auth.refresh 时
         * 投递只会得到 refresh_failed，界面不能说「下次请求自动续期」。
         */
        canAutoRefresh: c.autoRenewable
          && refreshCapable(opts.runtimeRegistry, c.pluginId, c.provider),
      })),
    }))
  );

  return sessions;
}

/**
 * 把登录拿到的 auth 落库。
 *
 * `meta` 只保留**插件自己给的**附加字段（`device_id` / `uid` 等），
 * 但要把 access/refresh/expires/accountId 剔掉 —— 它们有专用列，
 * 混进 meta 会产生两份可能不一致的真相。
 *
 * ── 为什么同时认 `key` 与 `metadata`（D-58）──
 * 插件生态有两套登录结果契约，凭据字段名不同：
 *
 *   · OAuth 系（autoclaw / codearts / loomy / minimax / catpaw / workbuddy）
 *     返回 `{ type: "success", access, refresh, expires }`
 *   · API-key 系（magpie/OpenCode 的 API-key 插件，当前只有 astudio）
 *     返回 `{ type: "success", key, metadata }`
 *
 * ⚠️ 两族的 `type` **都是** `"success"` —— 它是**结果状态**，不是鉴权方式。
 * 插件在 `loader()` / `usage()` 里判的 `auth.type === "api"` 是另一件事，
 * 两者同名不同义。第一版把登录结果的 `type` 当成鉴权类型记下来，
 * 结果什么都记不到（值恒为 `'success'`），表现为"登录成功、查额度却为空"。
 *
 * 宿主此前只读 `access`，于是 API-key 系插件**登录显示成功、token 却落成
 * 空串**（`hasAccess` 的判据是 `accessToken.length > 0`，立刻暴露成
 * "登录成功了但没登录上"）。这不是插件写错 —— `key` 是 magpie 的既有约定，
 * 由本层做归一化才符合"宿主适配生态"的分层。
 *
 * `metadata` 不展开、原样进 meta：它是插件自定义的附加数据
 * （astudio 在此放账号面的 Cookie 会话），投递时 `toRuntimeAuth`
 * 会把它摊回顶层供插件自己读。
 */
export async function persistLoginAuth(
  db: Database,
  pluginId: string,
  provider: string,
  slot: string,
  auth: Record<string, unknown>,
): Promise<void> {
  const { access, key, refresh, expires, accountId, email, account_id, uid, type, metadata, methodType, ...rest } = auth;
  void email;
  void account_id;
  void type; /* 结果状态（'success'/'failed'），不是鉴权类型，见下方注释 */

  /**
   * ── 凭据的鉴权类型：认 `methodType`，不认 `type` ──
   *
   * 这里踩过一次坑，值得写清楚。同一个词在插件生态里有两个意思：
   *
   *   `auth.type`       登录**结果状态**：`'success'` / `'failed'`（恒为 success）
   *   `method.type`     登录**方式**：`'oauth'`（浏览器/桌面端换 token）
   *                     还是 `'api'`（粘贴 API key / 长期 JWT）
   *
   * 插件在 `loader()` / `usage()` / `models()` 里判的是**后者**：
   *   `if (auth?.type !== "api" || !auth.key) return {}`
   *
   * 第一版拿登录结果的 `type` 当鉴权类型记下来，结果一个都记不到
   * （值恒为 `'success'`），表现为"登录成功、但一查额度就是空对象"。
   *
   * 也不能靠 token 长相猜：autoclaw 的 OAuth access token **同样是 JWT**
   * （实测 377 字符、三段式），猜错会让 6 个正常插件集体失效。
   * `methodType` 由会话层从 `methods[i].type` 原样带下来，这是唯一可靠的来源。
   *
   * 只在 `'api'` 时落库：`'oauth'` 是缺省（`toRuntimeAuth` 缺省即 oauth），
   * 写进去只会改变既有凭据行的形状，没有收益。
   */
  const authType = methodType === 'api' ? ('api' as const) : undefined;

  const extra: Record<string, unknown> = { ...rest };
  if (authType) extra.authType = authType;
  if (metadata !== undefined && metadata !== null) extra.metadata = metadata;

  await setPluginCredential(db, {
    pluginId,
    provider,
    slot,
    /* api 系用 `key`，oauth 系用 `access`；两者都有时以 `access` 为准 */
    accessToken: String(access ?? key ?? ''),
    refreshToken: (refresh as string | undefined) ?? null,
    expiresAt: typeof expires === 'number' ? expires : null,
    accountId: (accountId as string | undefined) ?? (uid as string | undefined) ?? null,
    meta: Object.keys(extra).length > 0 ? extra : null,
  });
}
