/**
 * 插件卸载（REQ-13 / REQ-14 / E1 / D-68）。
 *
 * ── 为什么从 `plugin-install-routes.ts` 拆出来 ──
 * 那个文件已经 787 行，贴着 800 行门禁。而卸载与安装**不是同一个关注点**：
 * 安装关心磁盘落盘与哈希校验，卸载关心"哪些数据该跟着消失、哪些必须留下"。
 * 混在一起会让「改卸载要连带读一遍 base64 解码」。
 *
 * ── 顺序有意：先删目录，成功后再动库 ──
 * 目录删不掉（EACCES / 被占用）就直接 500 且**库保持原样**。
 * 反过来先删库再删目录，会出现"库里没有、目录还在"的状态：那份代码
 * 不会再被任何一次启动加载（它不在 registry 里），但文件确实躺在那里，
 * 而界面已经宣称卸载完成 —— 使用者再也不会去检查。
 *
 * ── 账户：默认删，可选留（D-68）──
 * 原实现**强制保留**账户（只停用），理由是 REQ-13「别名绑定不能被连带删掉」。
 * 但保留之后没有任何清理入口：账户在供应商页被判 `plugin_managed_readonly`
 * （只读），而插件账户的删除端点挂在 `${P}/plugins/:id/accounts/:accountPk`
 * 下、以 `views(pluginId)` 为前提 —— 插件一卸载，registry 行没了，`views()`
 * 返回空，那个端点立刻 404。结果是账户和它的目录条目永久卡在库里，
 * 表现为「插件删了，但供应商页和设备目录里还有它」。
 *
 * 所以改成**卸载时问一句**：默认删（连带绑定一起删，因为账户是绑定的锚点），
 * 想保留路由配置的可以取消勾选。两种选择都必须如实回报删了几条绑定 ——
 * 那是使用者自己攒出来的数据，删了不可恢复。
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import { pluginProviderType, type LoginSessionManager, type RuntimePluginRegistry } from '@airouter/plugins';
import { changeSupplierStatus, removeSupplier } from '@airouter/admin';
import {
  clearPluginCredential,
  countAccountBindings,
  deletePluginRegistry,
  listAccounts,
  listPluginCredentials,
  listPluginRegistry,
  recordOperation,
  type Database,
} from '@airouter/storage';
import { assertSafePluginDir, removePluginDir, runtimeRootOf } from './plugin-disk';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

export interface PluginUninstallRoutesOptions {
  database: Database;
  /** 插件根目录（通常是 `plugins/`）；`runtime/` 子目录才是落盘位置 */
  pluginDir: string;
  runtimeRegistry: RuntimePluginRegistry;
  loginSessions: LoginSessionManager;
  /** 统一错误包装器，由 `plugin-routes.ts` 传入（保 traceId 口径一致） */
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
}

/** 卸载后的账户处置方式 */
export type AccountDisposal = 'delete' | 'keep';

/**
 * 读取 `removeAccounts` 选项。
 *
 * ── 为什么默认 true ──
 * 卸载的语义是"我不要这个东西了"。默认保留账户会让库里留下一坨
 * 删不掉的残留（见文件头注释），而"我以为删干净了，其实还在"的代价
 * 远大于"我多勾了一下"。
 *
 * ── 为什么读 body 而不是 query ──
 * DELETE 带 query 在前端 `request()` 里是支持的，但本机边界对写操作要求
 * `application/json` + `X-Airouter-Local`，body 已经是 JSON，用它更自然。
 * 兼容 `?removeAccounts=0` 只是为了 curl 调试方便 —— 两条路都认，
 * 但 body 优先，避免"前端发了 body、query 里还留着旧值"时行为飘忽。
 */
function readRemoveAccounts(req: FastifyRequest): boolean {
  const body = req.body as { removeAccounts?: unknown } | null | undefined;
  if (body && typeof body.removeAccounts === 'boolean') return body.removeAccounts;

  const q = (req.query ?? {}) as { removeAccounts?: unknown };
  if (typeof q.removeAccounts === 'string') {
    return !['0', 'false', 'no'].includes(q.removeAccounts.toLowerCase());
  }
  return true;
}

export function registerPluginUninstallRoutes(
  app: FastifyInstance,
  opts: PluginUninstallRoutesOptions,
): void {
  const { database: db, runtimeRegistry, loginSessions, guard } = opts;
  /** 落盘根：`<pluginDir>/runtime` —— 路径校验与删除都必须对着它 */
  const root = runtimeRootOf(opts.pluginDir);

  app.delete<{ Params: { id: string } }>(`${P}/plugins/:id`, (req, reply) =>
    guard(req, reply, async () => {
      const pluginId = req.params.id;

      /**
       * ── E4：这里**尤其**要过路径校验 ──
       * 这是唯一做递归删除的入口，也是唯一能毁数据的入口。
       * 正则 + `resolve` 后比对父目录，两道都要（理由见 plugin-disk.ts）。
       */
      const safe = assertSafePluginDir(root, pluginId);
      if (!safe.ok) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `插件 id "${pluginId}" 不合法，拒绝执行删除`,
          traceIdFor(req),
          { reason: safe.reason },
        ));
      }

      const removeAccounts = readRemoveAccounts(req);

      /**
       * ── 这里取 `filter` 而不是 `find`（D-68 修）──
       * 原代码用 `.find()` 只认第一个账户。多账号插件（同一个 providerType
       * 下可以有多条 accounts 行）卸载时，第二个及以后的账户既不会被停用、
       * 也不会被删 —— 它们留在库里指向一个已经不存在的插件。
       * 症状是"卸载了，但供应商页还有两个账号"。
       */
      const providerType = pluginProviderType(pluginId);
      const accts = (await listAccounts(db)).filter((a) => a.providerType === providerType);
      const credentials = await listPluginCredentials(db, pluginId);

      /**
       * 绑定数在**动手之前**数，而且要按账户分别汇总：
       * 返回值里要如实说"跟着删掉了几条绑定"。
       */
      const bindingsBefore = accts.length === 0
        ? 0
        : (await Promise.all(accts.map((a) => countAccountBindings(db, a.accountPk))))
          .reduce((sum, n) => sum + n, 0);

      const entry = runtimeRegistry.get(pluginId);
      /**
       * `codeStillLoaded` 必须在删目录**之前**取：删完之后 entry 还在
       * （E1 刻意保留），但语义上真正要回答的是"此刻代码是否还在进程里"。
       */
      const codeStillLoaded = Boolean(entry?.plugin);

      let removed = false;
      try {
        removed = await removePluginDir(root, pluginId);
      } catch (err) {
        req.log.error({ error: (err as Error).message, id: pluginId }, '[plugins] uninstall dir failed');
        return reply.code(500).send(errorBody(
          ERROR_CODES.INTERNAL_ERROR,
          `删除 plugins/runtime/${pluginId}/ 失败：${(err as Error).message}。数据库未改动，可修正后重试`,
          traceIdFor(req),
          { reason: 'uninstall_dir_failed', id: pluginId },
        ));
      }

      /* 什么都没有 —— 既无目录、无账户、无凭据、无 entry、也无库行，才是真的 404 */
      const registryRow = (await listPluginRegistry(db)).find((r) => r.pluginId === pluginId);
      if (!removed && accts.length === 0 && credentials.length === 0 && !entry && !registryRow) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND,
          `插件 "${pluginId}" 不存在（目录、账户、库记录都没有）`,
          traceIdFor(req),
        ));
      }

      /**
       * ── Q-3：凭据全部删除，不保留 ──
       * 插件代码没了就无法续期，留着的 token 是纯风险面、零用途。
       * 代价是重装后要重新登录 —— 这一条必须写在确认文案里（REQ-15）。
       */
      let credentialsCleared = 0;
      for (const c of credentials) {
        credentialsCleared += await clearPluginCredential(db, pluginId, c.provider);
      }

      /**
       * ── 账户：删 or 停用 ──
       *
       * 删除走 `removeSupplier` 而不是裸 `deleteAccount`：前者会写一条
       * `account.delete` 留痕。插件卸载顺带删掉使用者的账户（以及挂在
       * 它上面的别名绑定）是**需要事后能查**的动作，不能静默发生。
       *
       * 保留分支仍然只停用，保持 REQ-13 的原始语义。
       */
      let accountsRemoved = 0;
      let accountsDisabled = 0;
      let bindingsRemoved = 0;
      for (const acc of accts) {
        if (removeAccounts) {
          const r = await removeSupplier(db, acc.accountPk);
          bindingsRemoved += r.removedBindings;
          accountsRemoved += 1;
        } else {
          await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
          accountsDisabled += 1;
        }
      }

      /* ── Q-2：删行而不是留 enabled=false ── */
      await deletePluginRegistry(db, pluginId);

      await recordOperation(db, {
        action: 'plugin.uninstall',
        target: `plugin:${pluginId}`,
        result: 'ok',
      });

      /**
       * ── E1：entry 保留，只打标记 ──
       * REQ-14 要求列表里**不消失**（消失会让人以为彻底清掉了）。
       * 代价是插件实例与闭包（含 token 引用）继续驻留到下次重启 ——
       * 这是"如实告知"的代价，用 `codeResident` 显式说出来。
       */
      runtimeRegistry.markUninstalled(pluginId);

      /**
       * 清掉挂起登录会话：否则用户刚好在那一刻完成浏览器授权，
       * 凭据会被写回一个已卸载的插件名下（表现为"卸载了却出现登录成功的账号"）。
       */
      const sessionsDiscarded = loginSessions.discardByPlugin(pluginId);

      /**
       * 绑定数：保留账户时前后必须一致（这是 REQ-13 的原始断言）；
       * 删除账户时它必然减少，减少量就是 `bindingsRemoved`。
       *
       * 用一个字段两种含义会让人误判 —— 所以拆成
       * `bindingsKept`（还在的）与 `bindingsRemoved`（被删的），
       * 并且只在保留分支断言 `bindingsUnchanged`。
       */
      const bindingsKept = accts.length === 0
        ? 0
        : (await Promise.all(accts.map((a) => countAccountBindings(db, a.accountPk))))
          .reduce((sum, n) => sum + n, 0);

      const parts = [
        '目录已删除',
        removeAccounts
          ? `账户已删除${accountsRemoved > 0 ? `（${accountsRemoved} 个${bindingsRemoved > 0 ? `，连带 ${bindingsRemoved} 条别名绑定` : ''}）` : ''}`
          : '账户已停用、别名绑定保留',
        '凭据已清除',
      ];
      if (codeStillLoaded) parts.push('代码仍在内存中，重启后才彻底撤销执行权限');

      return {
        id: pluginId,
        removed,
        /** 账户处置：删了几条 / 停用了几条（两者相加 = 原账户数） */
        accountsRemoved,
        accountsDisabled,
        removeAccounts,
        /** 兼容旧字段：保留分支下为 true，删除分支下为 false */
        accountDisabled: accountsDisabled > 0,
        credentialsCleared,
        /** 保留分支：绑定行数（前后必须不变） */
        bindingsKept,
        /** 删除分支：被连带删掉的绑定数 */
        bindingsRemoved,
        bindingsUnchanged: removeAccounts ? bindingsRemoved === 0 : bindingsBefore === bindingsKept,
        codeStillLoaded,
        requiresRestart: true as const,
        sessionsDiscarded,
        message: `已卸载 ${pluginId}：${parts.join('、')}`,
      };
    }),
  );
}
