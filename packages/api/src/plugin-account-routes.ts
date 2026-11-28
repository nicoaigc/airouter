/**
 * 插件账号管理端点（D-37：一个插件可登录多个账号）。
 *
 * ── 为什么单独一个文件 ──
 * `plugin-routes.ts` 已经 758 行，贴着 800 行门禁；而"账户的增删改查"
 * 与"启用/停用插件"是不同关注点。更重要的是：这里每个端点都必须
 * 同时维护 **accounts 行** 与 **plugin_credentials 行** 的对应关系，
 * 把这套约束集中在一个文件里，才能一眼看出有没有漏掉半边。
 *
 * ── 槽位（slot）是什么 ──
 * 一个账号 = 一条 accounts 行 + 一份 (plugin, provider, slot) 凭据。
 * 账户行用 `plugin_slot` 记住自己读哪份凭据，数据面靠它取对应 token。
 * `default` 是单账号时代的遗留槽位，升级后行为不变。
 *
 * ── 绝不外发 token ──
 * 列表只回 `loggedIn` / `accountId` / `expired` 这类摘要；
 * 完整凭据只允许 `plugin-bridge` 在投递前读。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES, type PluginManifest } from '@airouter/contracts';
import { addExternalKey, changeSupplierStatus } from '@airouter/admin';
import {
  DEFAULT_PLUGIN_SLOT,
  deleteAccount,
  listAccounts,
  listPluginCredentials,
  clearPluginCredential,
  recordPluginCheckinResults,
  setAccountPluginProvider,
  setAccountPluginSlot,
  createAccount,
  updateAccount,
  type Database,
} from '@airouter/storage';
import { pluginProviderType, runPluginAccountAction, type LoadedRuntimePlugin, type RuntimePluginRegistry } from '@airouter/plugins';
import { readValidatedManifest, runtimeRootOf } from './plugin-disk';
import { recordCheckinTrace } from './plugin-activity-log';
import { credentialStoreOf } from './plugin-bridge';
import { classifyOutcome } from './plugin-checkin-routes';
import { pluginSlotContext } from './plugin-slot-context';
import { traceIdFor } from './trace';
import { refreshCapable } from './plugin-refresh-capability';
import type { PluginHotLoader } from './plugin-hot-load';

const P = '/api/v1/admin';

export interface PluginAccountRoutesOptions {
  database: Database;
  runtimeRegistry?: RuntimePluginRegistry;
  pluginDir: string;
  /** D-38：建账号前先把已授权的插件补加载，避免造出"能建、登不了"的账号 */
  hotLoader?: PluginHotLoader;
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
}

/** 管理面账号视图。**不含任何 token** */
export interface PluginAccountView {
  accountPk: string;
  name: string;
  /** 该账户走的插件通道；声明式插件账户为 null */
  provider: string | null;
  slot: string;
  status: string;
  loggedIn: boolean;
  accountId: string | null;
  expired: boolean | null;
  /** 库里有 refresh token（只是能力的一半，不能单凭它说"会自动续期"） */
  autoRenewable: boolean;
  /**
   * 到期后**真的**能自动续期：有 refresh token，且该 provider 实现了 auth.refresh。
   * 界面必须用这个字段区分「待续期」与「需重新登录」。
   */
  canAutoRefresh: boolean;
  keyCount: number;
  /**
   * 该账号的 provider 是否实现了签到钩子。
   *
   * 界面据此隐藏签到按钮 —— 给没有钩子的账号留一个点了必失败的按钮，
   * 比没有按钮更糟：使用者会以为是登录过期或网关故障。
   */
  canCheckin: boolean;
}

function newSlot(): string {
  /* 与 login-session 同款：不引 uuid 依赖，4 字节足够单人应用 */
  const bytes = new Uint8Array(4);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 与 manifest 的 allowedOutboundHosts 对齐的占位地址（候选展开要求非空 baseUrl） */
function baseUrlOf(manifest: PluginManifest): string {
  const host = manifest.permissions.allowedOutboundHosts[0];
  return host ? `https://${host}` : 'https://runtime-plugin.invalid';
}

/**
 * 只改名称。
 *
 * ── 为什么不用 `patchSupplier` ──
 * 那个函数吃 `accountPatch`，字段包括 `providerType` / `openaiBaseUrl` 等 ——
 * 在插件账户上这些都是**只读**的（改了就与凭据指向脱钩，D-38/D-42）。
 * 这里刻意只传 `{ name }`，让"能改什么"由类型层面就限死，
 * 而不是指望调用方不传别的字段。
 */
async function renameAccount(db: Database, accountPk: string, name: string): Promise<void> {
  const row = await updateAccount(db, accountPk, { name });
  if (!row) throw new Error(`account ${accountPk} vanished during rename`);
}

export function registerPluginAccountRoutes(
  app: FastifyInstance,
  opts: PluginAccountRoutesOptions,
): void {
  const { database: db, guard } = opts;

  /**
   * 声明信息优先取内存注册表（已加载的插件），否则回落到**磁盘清单**。
   * 插件刚装好还没重启时也允许先建账号 —— 与 enable 的 `requiresRestart`
   * 口径一致：账户可以先备好，等重启后再登录。
   */
  async function declared(pluginId: string): Promise<{ providers: string[]; baseUrl: string } | null> {
    const entry = opts.runtimeRegistry?.get(pluginId);
    if (entry) return {
      providers: [...entry.providers],
      baseUrl: baseUrlOf(entry.manifest),
    };
    const disk = await readValidatedManifest(runtimeRootOf(opts.pluginDir), pluginId);
    if (!disk.ok) return null;
    return {
      providers: [...(disk.manifest.runtime?.providers ?? [])],
      baseUrl: baseUrlOf(disk.manifest),
    };
  }

  /**
   * 账号级动作（查额度 / 签到）的前置检查。
   *
   * ── 四道检查各自对应一种"查不到"的原因 ──
   * 它们的下一步动作完全不同，所以必须分开报，不能合成一句"操作失败"：
   *
   * | 原因 | 状态码 | 使用者该做什么 |
   * |---|---|---|
   * | 账号不存在 | 404 | 刷新列表（可能已被别处删掉） |
   * | 插件代码没加载 | 409 | 去插件页启用（D-38 会就地加载） |
   * | 账号没绑 provider | 409 | 这个账号没有通道，查不了额度 |
   */
  async function accountActionContext(
    pluginId: string,
    accountPk: string,
  ): Promise<
    | {
        ok: true;
        plugin: LoadedRuntimePlugin;
        pluginId: string;
        accountPk: string;
        provider: string;
        slot: string;
      }
    | { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> }
  > {
    const view = (await views(pluginId)).find((v) => v.accountPk === accountPk);
    if (!view) {
      return {
        ok: false, status: 404, code: ERROR_CODES.NOT_FOUND,
        message: 'plugin account not found',
      };
    }
    if (!view.provider) {
      return {
        ok: false, status: 409, code: ERROR_CODES.INVALID_REQUEST,
        message:
          'this account has no provider bound, so there is no channel to ask for usage; '
          + 'delete it and create one with a channel selected',
        details: { reason: 'no_provider_bound' },
      };
    }
    const entry = opts.runtimeRegistry?.get(pluginId) ?? null;
    if (!entry?.plugin) {
      return {
        ok: false, status: 409, code: ERROR_CODES.INVALID_REQUEST,
        message: entry
          ? `plugin "${pluginId}" is installed but its code is not loaded; enable it first`
          : `plugin "${pluginId}" is not registered`,
        details: { reason: 'plugin_not_loaded', loadError: entry?.error ?? null },
      };
    }
    return {
      ok: true,
      plugin: entry.plugin,
      pluginId,
      accountPk,
      provider: view.provider,
      slot: view.slot,
    };
  }

  /**
   * 组装视图：账户与凭据按 (provider, slot) 对齐，不按数组下标。
   *
   * 签到能力按 provider 判定，与自动签到候选名单（plugin-checkin-routes）
   * 用同一处实例解析：同一个插件的不同 provider 可以各自实现或不实现
   * checkin，整包一刀切会让不支持的账号也看到一个点了必报错的按钮。
   * 续期能力同理，但走更严格的实例解析（见 refreshCapable）。
   */
  async function views(pluginId: string): Promise<PluginAccountView[]> {
    const providerType = pluginProviderType(pluginId);
    const rows = (await listAccounts(db)).filter((a) => a.providerType === providerType);
    const creds = await listPluginCredentials(db, pluginId);
    const entry = opts.runtimeRegistry?.get(pluginId);
    return rows.map((a) => {
      const slot = a.pluginSlot ?? DEFAULT_PLUGIN_SLOT;
      const c = creds.find((x) => x.provider === a.pluginProvider && x.slot === slot) ?? null;
      /** 插件未加载或账号没绑 provider 时，能力只能是 false */
      const instance = entry?.plugin && a.pluginProvider
        ? entry.plugin.perProvider.get(a.pluginProvider) ?? entry.plugin.instance
        : null;
      return {
        accountPk: a.accountPk,
        name: a.name,
        provider: a.pluginProvider,
        slot,
        status: a.status,
        loggedIn: Boolean(c?.hasAccess),
        accountId: c?.accountId ?? null,
        expired: c?.expired ?? null,
        autoRenewable: c?.autoRenewable ?? false,
        canAutoRefresh: Boolean(c?.autoRenewable)
          && refreshCapable(opts.runtimeRegistry, pluginId, a.pluginProvider),
        keyCount: a.keyCount,
        canCheckin: typeof instance?.auth?.checkin === 'function',
      };
    });
  }

  /** 列出该插件下的全部账号（含单账号时代的 default） */
  app.get<{ Params: { id: string } }>(`${P}/plugins/:id/accounts`, (req, reply) =>
    guard(req, reply, async () => ({ data: await views(req.params.id) })),
  );

  /**
   * 新增一个账号：建账户 + 占位 Key + 记下 (provider, slot)。
   *
   * **这里不登录**。凭据要等用户在登录抽屉里走完整流程才写入，
   * 所以新账号一开始是 `loggedIn=false`，界面如实标注"待登录"。
   */
  app.post<{
    Params: { id: string };
    Body: { name?: string; provider?: string };
  }>(`${P}/plugins/:id/accounts`, (req, reply) =>
    guard(req, reply, async () => {
      const pluginId = req.params.id;
      /**
       * D-38：账号与凭据都要等插件代码在进程里才有用。这里先自愈加载，
       * 失败时**不拒绝建账号**（账户是配置，先备好是合法的），但把原因
       * 原样回给界面 —— 否则使用者只会看到"账号建好了、登录按钮没反应"。
       */
      const hot = opts.hotLoader ? await opts.hotLoader.ensureLoaded(pluginId) : null;
      const info = await declared(pluginId);
      if (!info) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND, 'plugin not found on disk', traceIdFor(req),
        ));
      }
      const provider = req.body?.provider ?? info.providers[0] ?? '';
      if (!info.providers.includes(provider)) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `provider "${provider}" is not declared by this plugin`,
          traceIdFor(req),
          { declaredProviders: info.providers },
        ));
      }
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (name.length > 64) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, 'account name too long (max 64)', traceIdFor(req),
        ));
      }

      const slot = newSlot();
      const created = await createAccount(db, {
        name: name || `plugin:${pluginId} #${slot}`,
        providerType: pluginProviderType(pluginId),
        openaiBaseUrl: info.baseUrl,
      });
      if (!created) {
        return reply.code(500).send(errorBody(
          ERROR_CODES.INTERNAL_ERROR, 'account insert returned no row', traceIdFor(req),
        ));
      }
      /**
       * 占位 Key 不能省：候选展开是「一个 Key 一个候选」，
       * 没有 active Key 的账户**根本进不了选路**，界面却会显示已登录 ——
       * 这是 D-31 启用流程里已经踩过一次的坑。
       */
      await addExternalKey(db, created.accountPk, '', 'plugin credential');
      await setAccountPluginProvider(db, created.accountPk, provider);
      await setAccountPluginSlot(db, created.accountPk, slot);

      const list = await views(pluginId);
      return {
        data: list.find((v) => v.accountPk === created.accountPk) ?? null,
        slot,
        message: '账号已创建，请在登录抽屉里对这个账号发起登录',
        ...(hot && !hot.ok
          ? { warning: `插件代码尚未加载（${hot.status}：${hot.reason ?? '未知原因'}），登录会失败` }
          : {}),
      };
    })
  );

  /**
   * 改一个账号：启停（`status`）与改名（`name`）。
   *
   * ── 为什么改名必须走这个端点，而不是供应商页 ──
   * 插件账户在供应商页是**只读**的（D-38 的 `plugin_managed_readonly`）：
   * providerType / pluginProvider / pluginSlot 三者共同决定它读哪份凭据，
   * 手改会破坏一致性。但 `name` 不属于那套约束 —— 它纯粹是给人看的标签。
   * 所以它是插件账户里**唯一**可以自由编辑的字段，由这里单独开口子，
   * 而不是放宽供应商页的只读守卫。
   *
   * ── 为什么 name 与 status 共用一个 PATCH ──
   * 两者都只作用于一条账户行、都不改凭据指向。分成两个端点会让
   * "改个名字顺手停掉账号"的误操作变成两次请求，但收益不足以抵消接口膨胀。
   * 关键约束在下面：**只改传了的那一个**，没传的绝不覆盖。
   */
  app.patch<{
    Params: { id: string; accountPk: string };
    Body: { status?: unknown; name?: unknown };
  }>(`${P}/plugins/:id/accounts/:accountPk`, (req, reply) =>
    guard(req, reply, async () => {
      const rawStatus = req.body?.status;
      const rawName = req.body?.name;
      const hasStatus = rawStatus !== undefined;
      const hasName = rawName !== undefined;

      if (!hasStatus && !hasName) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          'nothing to update: pass status and/or name',
          traceIdFor(req),
        ));
      }
      if (hasStatus && rawStatus !== 'active' && rawStatus !== 'disabled') {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, 'status must be active or disabled', traceIdFor(req),
        ));
      }
      /**
       * 名称非空且 ≤64。不用 `trim()` 后判空就存 —— 全空格的名字在列表里
       * 与空字符串无法区分，等于把这个账号变成一条没有标签的行。
       */
      let name: string | undefined;
      if (hasName) {
        if (typeof rawName !== 'string') {
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST, 'name must be a string', traceIdFor(req),
          ));
        }
        name = rawName.trim();
        if (name.length === 0) {
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST, 'name must not be empty', traceIdFor(req),
          ));
        }
        if (name.length > 64) {
          return reply.code(400).send(errorBody(
            ERROR_CODES.INVALID_REQUEST, 'account name too long (max 64)', traceIdFor(req),
          ));
        }
      }

      const view = (await views(req.params.id)).find((v) => v.accountPk === req.params.accountPk);
      if (!view) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND, 'plugin account not found', traceIdFor(req),
        ));
      }

      if (name !== undefined) await renameAccount(db, view.accountPk, name);
      if (hasStatus) await changeSupplierStatus(db, view.accountPk, { status: rawStatus });

      const status = hasStatus ? (rawStatus as string) : view.status;
      return { ...view, ...(name !== undefined ? { name } : {}), status };
    })
  );

  /**
   * 查这个账号的额度（D-46）。
   *
   * ── 为什么按账号而不是按插件 ──
   * 额度属于**账号**（一个订阅号的余额），不是插件的属性。
   * 同一插件的两个账号各有一份余额，混在一起会让"我还剩多少"没有答案。
   *
   * ── 为什么是 GET 而不是 POST ──
   * 只读。但它会 `await` 插件发一次上游请求（可能几秒），
   * 所以前端要当"需要时间的读"处理，不能用它做轮询。
   *
   * ── 副作用的口径要诚实 ──
   * 少数插件在 `usage` 里顺带补签（autoclaw 的 `signinOnUsage`，默认关）。
   * 这一点写在响应注释里，不假装它绝对无副作用。
   */
  app.get<{ Params: { id: string; accountPk: string } }>(
    `${P}/plugins/:id/accounts/:accountPk/usage`,
    (req, reply) => guard(req, reply, async () => {
      const prepared = await accountActionContext(req.params.id, req.params.accountPk);
      if (!prepared.ok) {
        return reply.code(prepared.status).send(errorBody(
          prepared.code, prepared.message, traceIdFor(req), prepared.details,
        ));
      }
      const { plugin, accountPk: _pk, slot, provider, pluginId } = prepared;

      const r = await pluginSlotContext.run(slot, () => runPluginAccountAction(
        {
          plugin,
          pluginId,
          provider,
          store: credentialStoreOf(db, slot),
        },
        'usage',
      ));

      return {
        pluginId,
        accountPk: prepared.accountPk,
        provider,
        slot,
        ok: r.ok,
        kind: r.kind,
        /** 插件原始返回，**不含 token**（插件只回额度摘要） */
        data: r.data,
        message: r.message,
        latencyMs: r.latencyMs,
        refreshed: r.refreshed,
      };
    })
  );

  /**
   * 手动签到这个账号（D-46）。
   *
   * ── 为什么必须 POST ──
   * 它会**改上游状态**（领取当日积分）。GET 会被浏览器预取、链接预览、
   * 甚至"刷新页面"意外触发，而签到一天只有一次 —— 误触发一次就没了。
   *
   * ── 为什么不做自动重试 ──
   * 失败可能发生在"上游已受理、响应丢了"之后。重试会得到"今日已领"，
   * 而使用者看到的是"签到失败"—— 比不重试更糟。这里只做一次，
   * 结果原样回报，由使用者决定要不要再点。
   */
  app.post<{ Params: { id: string; accountPk: string } }>(
    `${P}/plugins/:id/accounts/:accountPk/checkin`,
    (req, reply) => guard(req, reply, async () => {
      const prepared = await accountActionContext(req.params.id, req.params.accountPk);
      if (!prepared.ok) {
        return reply.code(prepared.status).send(errorBody(
          prepared.code, prepared.message, traceIdFor(req), prepared.details,
        ));
      }
      const { plugin, slot, provider, pluginId } = prepared;

      const r = await pluginSlotContext.run(slot, () => runPluginAccountAction(
        { plugin, pluginId, provider, store: credentialStoreOf(db, slot) },
        'checkin',
      ));

      /**
       * `outcome` 是 magpie 的契约字段。插件可能放在 `data.outcome`，
       * 也可能因为 threw 而没有 —— 用 `kind` 兜一层，让前端只需读一个字段。
       */
      const outcome = typeof r.data?.outcome === 'string' ? r.data.outcome : null;
      const checkinClass = classifyOutcome(outcome, r.ok);
      const credit = typeof r.data?.credit === 'number' ? r.data.credit : undefined;

      /**
       * 把这次结论存成当天快照：总览页只读它，不会为了"看签到没"去打上游。
       * 落库失败只记日志 —— 签到本身已经成功，返回 5xx 会诱导使用者再点一次。
       */
      try {
        await recordPluginCheckinResults(db, [{
          pluginId,
          accountPk: prepared.accountPk,
          ok: r.ok,
          outcome,
          checkinClass,
          ...(credit !== undefined ? { credit } : {}),
          message: r.message,
        }]);
      } catch (err) {
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '[plugins] failed to persist manual checkin result',
        );
      }

      /**
       * 手动签到同样写只增留痕，`plugin.checkin.manual:*` 与自动批量区分。
       * 留痕目标用 accountPk 而非展示名：账号改名后历史仍指向同一条记录。
       */
      await recordCheckinTrace(db, {
        pluginId,
        accountName: prepared.accountPk,
        checkinClass,
        ok: r.ok,
        ...(credit !== undefined ? { credit } : {}),
      }, 'manual');
      req.log.info({
        pluginId,
        accountPk: prepared.accountPk,
        outcome,
        class: checkinClass,
        credit,
        message: r.message,
        latencyMs: r.latencyMs,
      }, '[plugins] manual checkin finished');

      return {
        pluginId,
        accountPk: prepared.accountPk,
        provider,
        slot,
        ok: r.ok,
        kind: r.kind,
        outcome,
        data: r.data,
        message: r.message,
        latencyMs: r.latencyMs,
        refreshed: r.refreshed,
      };
    })
  );

  /**
   * 删除账号：连账户（级联删 Key / 别名绑定）和该槽位的凭据一起清。
   *
   * 若同一 (provider, slot) 还被别的账户引用，**保留凭据** —— 那种情况下
   * 删掉会让仍然存在的账户突然变成未登录。正常流程不会出现共享槽位，
   * 但宁可留一份孤儿凭据，也不要"删 A 把 B 挤下线"。
   */
  app.delete<{ Params: { id: string; accountPk: string } }>(
    `${P}/plugins/:id/accounts/:accountPk`,
    (req, reply) => guard(req, reply, async () => {
      const pluginId = req.params.id;
      const all = await views(pluginId);
      const view = all.find((v) => v.accountPk === req.params.accountPk);
      if (!view) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND, 'plugin account not found', traceIdFor(req),
        ));
      }
      const result = await deleteAccount(db, view.accountPk);
      const shared = all.some((v) =>
        v.accountPk !== view.accountPk && v.provider === view.provider && v.slot === view.slot);
      let credentialsCleared = 0;
      if (!shared && view.provider) {
        credentialsCleared = await clearPluginCredential(db, pluginId, view.provider, view.slot);
      }
      return {
        pluginId,
        accountPk: view.accountPk,
        deleted: result.deleted,
        removedBindings: result.removedBindings,
        credentialsCleared,
        keptSharedCredential: shared,
      };
    })
  );
}
