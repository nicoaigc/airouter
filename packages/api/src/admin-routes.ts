/**
 * 管理面路由装配（M1 / FR-04 / FR-05）。
 *
 * 本文件只做三件事：取 database、转发到 admin 的业务函数、映射错误码。
 * 校验与业务都在 admin 包内 —— 这样业务逻辑可以脱离 HTTP 测试，
 * 不用为了测"重复绑定是否被拦"去构造一个 Fastify 请求。
 *
 * 边界：所有 `/api/v1/admin/*` 请求的 Host / 自定义头 / JSON 校验
 * 由 local-boundary.ts 在 onRequest 阶段统一完成，本文件不重复实现。
 * 重复实现的后果是两处规则逐渐漂移，最终有一个口子没校验。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody } from '@airouter/contracts';
import {
  addBinding,
  addKey,
  changeBindingStatus,
  changeClientKeyStatus,
  changeKeyStatus,
  changeRouteAliasStatus,
  changeSupplierStatus,
  createClientKey,
  createRouteAlias,
  createSupplier,
  getSupplier,
  listAliasBindings,
  listClientKeys,
  listKeys,
  listRouteAliases,
  listSuppliers,
  listTypes,
  patchBinding,
  patchKey,
  patchSupplier,
  patchType,
  removeBinding,
  removeClientKey,
  removeKey,
  removeRouteAlias,
  removeSupplier,
  removeType,
  reorderAliasBindings,
  upsertType,
  AdminError,
} from '@airouter/admin';
import type { Database } from '@airouter/storage';
import { getAccountKey } from '@airouter/storage';
import { traceIdFor } from './trace';

/** 路径参数 id 的宽松校验：不合规直接 404，不进入业务层。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 统一包装：把 AdminError 映射成契约错误体，其它异常继续上抛给全局处理器。
 *
 * 为什么不在这里 catch 全部异常：5xx 的 message 可能含 SQL 片段与路径，
 * 全局处理器会把它们替换成固定文案。在这里吞掉就绕过了那道保护。
 */
async function guard<T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof AdminError) {
      return reply
        .code(err.status)
        .send(errorBody(err.code, err.message, traceIdFor(req), err.details));
    }
    throw err;
  }
}

function requireUuid(id: string | undefined): string {
  if (!id || !UUID_RE.test(id)) throw AdminError.notFound('resource');
  return id;
}

/**
 * ── 插件账户只读守卫（D-38）──
 *
 * 插件账户的 providerType / base_url / plugin_provider / plugin_slot / Key
 * 全部由插件清单与登录流程决定。在供应商页手改其中任意一项，都会让
 * 「库里的账户」与「插件运行时」对不上：轻则取不到凭据、重则把带 token 的
 * 请求打到一个插件根本不认的地址。这类账户只能在插件管理页增删改。
 *
 * 判定用 `providerType` 前缀 **或** `pluginProvider` 非空，取并集：
 * 老数据可能只有其中一列（D-31 之前建的账户、或手工修过库）。
 *
 * 只拦 HTTP 入口，不进 admin 包业务函数 —— 插件启用/停用流程会直接调
 * `patchSupplier` / `changeSupplierStatus` 刷新自己的账户，那是合法的内部写。
 */
async function requireEditableSupplier(db: Database, accountPk: string): Promise<void> {
  const row = await getSupplier(db, accountPk);
  if (row.providerType.startsWith('plugin:') || row.pluginProvider !== null) {
    throw AdminError.forbidden(
      '该账户由插件托管，供应商页只读；请到「插件管理」中启用/停用、新增账号或卸载插件',
      { reason: 'plugin_managed_readonly', providerType: row.providerType },
    );
  }
}

async function requireEditableKey(db: Database, keyPk: string): Promise<void> {
  const found = await getAccountKey(db, keyPk);
  if (found) await requireEditableSupplier(db, found.accountPk);
}

export function registerAdminRoutes(
  app: FastifyInstance,
  db: Database,
  opts: { onCircuitPolicyChanged?: () => Promise<void> } = {},
): void {
  const P = '/api/v1/admin';

  /**
   * 账户/Key 增删或策略改动后刷新熔断器的策略快照。
   *
   * 只在写成功后调用：写失败还刷新只会白读一次库。
   * 启停账户不刷新 —— 停用的账户本就不会进候选，它的 Key 是否留在
   * 策略 Map 里对选路没有影响。
   */
  const refreshPolicies = async (): Promise<void> => {
    if (opts.onCircuitPolicyChanged) await opts.onCircuitPolicyChanged();
  };

  /* ── 供应商账户 ────────────────────────────────────────── */

  app.get(`${P}/suppliers`, (req, reply) => guard(req, reply, () => listSuppliers(db)));

  app.get<{ Params: { id: string } }>(`${P}/suppliers/:id`, (req, reply) =>
    guard(req, reply, () => getSupplier(db, requireUuid(req.params.id)))
  );

  app.post(`${P}/suppliers`, (req, reply) =>
    guard(req, reply, async () => {
      /* 不能从供应商页手工造一个 plugin:* 账户：它不会有任何凭据关联 */
      const b = req.body as Record<string, unknown> | null;
      if (b && typeof b.providerType === 'string' && b.providerType.startsWith('plugin:')) {
        throw AdminError.forbidden(
          '插件账户由插件管理页创建，供应商页不可手工新建',
          { reason: 'plugin_managed_readonly', providerType: b.providerType },
        );
      }
      const row = await createSupplier(db, req.body);
      return reply.code(201).send(row);
    })
  );

  app.patch<{ Params: { id: string } }>(`${P}/suppliers/:id`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableSupplier(db, id);
      const row = await patchSupplier(db, id, req.body);
      await refreshPolicies();
      return row;
    })
  );

  /**
   * 启停与更新分开：POST 语义是「执行一个动作」而非「改一个字段」。
   * 用 PATCH /suppliers/:id { status } 也能实现，但那样前端两个按钮
   * 会共用同一个错误处理路径，失败时无法区分是"改名失败"还是"停用失败"。
   *
   * 插件账户的启停同样收敛到插件管理页：两边都能改状态会让「插件已停用、
   * 账户却 active」这种组合悄悄出现，而选路只看账户状态。
   */
  app.post<{ Params: { id: string } }>(`${P}/suppliers/:id/enable`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableSupplier(db, id);
      return changeSupplierStatus(db, id, { ...(req.body as object), status: 'active' });
    })
  );

  app.post<{ Params: { id: string } }>(`${P}/suppliers/:id/disable`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableSupplier(db, id);
      return changeSupplierStatus(db, id, { ...(req.body as object), status: 'disabled' });
    })
  );

  app.delete<{ Params: { id: string } }>(`${P}/suppliers/:id`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableSupplier(db, id);
      const row = await removeSupplier(db, id);
      await refreshPolicies();
      return row;
    })
  );

  /* ── 账户下的上游 Key ───────────────────────────────────── */

  /* 查看仍放行：只读不会破坏插件与账户的对应关系 */
  app.get<{ Params: { id: string } }>(`${P}/suppliers/:id/keys`, (req, reply) =>
    guard(req, reply, () => listKeys(db, requireUuid(req.params.id)))
  );

  app.post<{ Params: { id: string } }>(`${P}/suppliers/:id/keys`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableSupplier(db, id);
      const row = await addKey(db, id, req.body);
      await refreshPolicies();
      return reply.code(201).send(row);
    })
  );

  app.patch<{ Params: { id: string } }>(`${P}/keys/:id`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableKey(db, id);
      return patchKey(db, id, req.body);
    })
  );

  app.post<{ Params: { id: string } }>(`${P}/keys/:id/enable`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableKey(db, id);
      return changeKeyStatus(db, id, { ...(req.body as object), status: 'active' });
    })
  );

  app.post<{ Params: { id: string } }>(`${P}/keys/:id/disable`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableKey(db, id);
      return changeKeyStatus(db, id, { ...(req.body as object), status: 'disabled' });
    })
  );

  app.delete<{ Params: { id: string } }>(`${P}/keys/:id`, (req, reply) =>
    guard(req, reply, async () => {
      const id = requireUuid(req.params.id);
      await requireEditableKey(db, id);
      const row = await removeKey(db, id);
      await refreshPolicies();
      return row;
    })
  );

  /* ── 模型别名与绑定 ─────────────────────────────────────── */

  app.get(`${P}/aliases`, (req, reply) => guard(req, reply, () => listRouteAliases(db)));

  app.post(`${P}/aliases`, (req, reply) =>
    guard(req, reply, async () => {
      const row = await createRouteAlias(db, req.body);
      return reply.code(201).send(row);
    })
  );

  app.post<{ Params: { alias: string } }>(`${P}/aliases/:alias/enable`, (req, reply) =>
    guard(req, reply, () =>
      changeRouteAliasStatus(db, req.params.alias, { ...(req.body as object), status: 'active' })
    )
  );

  app.post<{ Params: { alias: string } }>(`${P}/aliases/:alias/disable`, (req, reply) =>
    guard(req, reply, () =>
      changeRouteAliasStatus(db, req.params.alias, { ...(req.body as object), status: 'disabled' })
    )
  );

  app.delete<{ Params: { alias: string } }>(`${P}/aliases/:alias`, (req, reply) =>
    guard(req, reply, () => removeRouteAlias(db, req.params.alias))
  );

  app.get<{ Params: { alias: string } }>(`${P}/aliases/:alias/bindings`, (req, reply) =>
    guard(req, reply, () => listAliasBindings(db, req.params.alias))
  );

  app.post<{ Params: { alias: string } }>(`${P}/aliases/:alias/bindings`, (req, reply) =>
    guard(req, reply, async () => {
      const row = await addBinding(db, req.params.alias, req.body);
      return reply.code(201).send(row);
    })
  );

  /**
   * 整租重排。POST 而非 PATCH：这是一次动作（重写全部 priority），
   * 不是对单个资源的字段更新；用 POST 也让「body 必须是完整数组」更自然。
   */
  app.post<{ Params: { alias: string } }>(`${P}/aliases/:alias/bindings/reorder`, (req, reply) =>
    guard(req, reply, () => reorderAliasBindings(db, req.params.alias, req.body))
  );

  app.patch<{ Params: { id: string } }>(`${P}/bindings/:id`, (req, reply) =>
    guard(req, reply, () => patchBinding(db, requireUuid(req.params.id), req.body))
  );

  app.post<{ Params: { id: string } }>(`${P}/bindings/:id/enable`, (req, reply) =>
    guard(req, reply, () =>
      changeBindingStatus(db, requireUuid(req.params.id), { ...(req.body as object), status: 'active' })
    )
  );

  app.post<{ Params: { id: string } }>(`${P}/bindings/:id/disable`, (req, reply) =>
    guard(req, reply, () =>
      changeBindingStatus(db, requireUuid(req.params.id), { ...(req.body as object), status: 'disabled' })
    )
  );

  app.delete<{ Params: { id: string } }>(`${P}/bindings/:id`, (req, reply) =>
    guard(req, reply, () => removeBinding(db, requireUuid(req.params.id)))
  );

  /* ── 客户端 Key ─────────────────────────────────────────── */

  app.get(`${P}/client-keys`, (req, reply) => guard(req, reply, () => listClientKeys(db)));

  /**
   * 创建响应必须 `Cache-Control: no-store`。
   * 这是唯一会返回明文密钥的接口，任何中间缓存留下副本
   * 都等于把"只显示一次"变成"缓存里一直有"。
   */
  app.post(`${P}/client-keys`, (req, reply) =>
    guard(req, reply, async () => {
      const row = await createClientKey(db, req.body);
      reply.header('Cache-Control', 'no-store');
      return reply.code(201).send(row);
    })
  );

  app.post<{ Params: { id: string } }>(`${P}/client-keys/:id/enable`, (req, reply) =>
    guard(req, reply, () =>
      changeClientKeyStatus(db, requireUuid(req.params.id), { ...(req.body as object), status: 'active' })
    )
  );

  app.post<{ Params: { id: string } }>(`${P}/client-keys/:id/disable`, (req, reply) =>
    guard(req, reply, () =>
      changeClientKeyStatus(db, requireUuid(req.params.id), { ...(req.body as object), status: 'disabled' })
    )
  );

  app.delete<{ Params: { id: string } }>(`${P}/client-keys/:id`, (req, reply) =>
    guard(req, reply, () => removeClientKey(db, requireUuid(req.params.id)))
  );

  /* ── 供应商类型 ─────────────────────────────────────────── */

  app.get(`${P}/provider-types`, (req, reply) => guard(req, reply, () => listTypes(db)));

  app.put(`${P}/provider-types`, (req, reply) =>
    guard(req, reply, async () => {
      const row = await upsertType(db, req.body);
      return reply.code(201).send(row);
    })
  );

  app.patch<{ Params: { key: string } }>(`${P}/provider-types/:key`, (req, reply) =>
    guard(req, reply, () => patchType(db, req.params.key, req.body))
  );

  app.delete<{ Params: { key: string } }>(`${P}/provider-types/:key`, (req, reply) =>
    guard(req, reply, () => removeType(db, req.params.key))
  );

  /* FR-19：/api/admin/* 由 app.ts 统一重写到 /api/v1/admin/*，不再需要 501 占位。 */
}
