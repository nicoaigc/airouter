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
  setAccountPluginProvider,
  setAccountPluginSlot,
  createAccount,
  type Database,
} from '@airouter/storage';
import { pluginProviderType, type RuntimePluginRegistry } from '@airouter/plugins';
import { readValidatedManifest, runtimeRootOf } from './plugin-disk';
import { traceIdFor } from './trace';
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
  keyCount: number;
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

  /** 组装视图：账户与凭据按 (provider, slot) 对齐，不按数组下标 */
  async function views(pluginId: string): Promise<PluginAccountView[]> {
    const providerType = pluginProviderType(pluginId);
    const rows = (await listAccounts(db)).filter((a) => a.providerType === providerType);
    const creds = await listPluginCredentials(db, pluginId);
    return rows.map((a) => {
      const slot = a.pluginSlot ?? DEFAULT_PLUGIN_SLOT;
      const c = creds.find((x) => x.provider === a.pluginProvider && x.slot === slot) ?? null;
      return {
        accountPk: a.accountPk,
        name: a.name,
        provider: a.pluginProvider,
        slot,
        status: a.status,
        loggedIn: Boolean(c?.hasAccess),
        accountId: c?.accountId ?? null,
        expired: c?.expired ?? null,
        keyCount: a.keyCount,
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

  /** 单独启停某个账号（停用只影响这一个账号，其他账号照常投递） */
  app.patch<{
    Params: { id: string; accountPk: string };
    Body: { status?: string };
  }>(`${P}/plugins/:id/accounts/:accountPk`, (req, reply) =>
    guard(req, reply, async () => {
      const status = req.body?.status;
      if (status !== 'active' && status !== 'disabled') {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST, 'status must be active or disabled', traceIdFor(req),
        ));
      }
      const view = (await views(req.params.id)).find((v) => v.accountPk === req.params.accountPk);
      if (!view) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND, 'plugin account not found', traceIdFor(req),
        ));
      }
      await changeSupplierStatus(db, view.accountPk, { status });
      return { ...view, status };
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
