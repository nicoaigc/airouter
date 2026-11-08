/**
 * 管理面 · 模型别名与绑定（FR-05）。
 *
 * 最容易被写错的是「删掉最后一个绑定之后会发生什么」。
 * PRD 的验收条件写得很明确：请求该别名必须返回**明确的 404 模型不存在**，
 * 而不是 500。因此本层在删除时只做数据动作，把 404 的判定留在选路层
 * （resolveCandidates 返回空数组 → 数据面统一 404），
 * 不要在这里"顺手补一个默认绑定"来避免空态 —— 那会让 404 变成静默换路。
 */
import { z } from 'zod';
import {
  aliasInput,
  bindingInput,
  bindingPatch,
  reorderInput,
  statusPatch,
} from '@airouter/contracts';
import {
  createBinding,
  deleteAlias,
  deleteBinding,
  getAccount,
  listAliases,
  listBindings,
  recordOperation,
  reorderBindings,
  setAliasStatus,
  setBindingStatus,
  updateBinding,
  upsertAlias,
  type Database,
} from '@airouter/storage';
import { AdminError } from './errors';

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    throw AdminError.invalid('invalid request body', {
      fields: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

export async function listRouteAliases(db: Database) {
  return listAliases(db);
}

export async function createRouteAlias(db: Database, body: unknown) {
  const input = parse(aliasInput, body);
  const existing = await listAliases(db);
  if (existing.some((a) => a.alias === input.alias)) {
    throw AdminError.duplicate(`alias ${input.alias}`);
  }
  const row = await upsertAlias(db, input.alias, input.status ?? 'active');
  await recordOperation(db, {
    action: 'alias.create',
    target: `alias:${input.alias}`,
    result: 'ok',
  });
  return row;
}

export async function changeRouteAliasStatus(db: Database, alias: string, body: unknown) {
  const { status } = parse(statusPatch, body);
  const ok = await setAliasStatus(db, alias, status);
  if (!ok) throw AdminError.notFound('alias');
  await recordOperation(db, {
    action: `alias.${status === 'active' ? 'enable' : 'disable'}`,
    target: `alias:${alias}`,
    result: 'ok',
  });
  const all = await listAliases(db);
  return all.find((a) => a.alias === alias) ?? null;
}

export async function removeRouteAlias(db: Database, alias: string) {
  const res = await deleteAlias(db, alias);
  if (!res.deleted) throw AdminError.notFound('alias');
  await recordOperation(db, { action: 'alias.delete', target: `alias:${alias}`, result: 'ok' });
  return { deleted: true, removedBindings: res.removedBindings };
}

/* ── 绑定 ─────────────────────────────────────────────────── */

export async function listAliasBindings(db: Database, alias: string) {
  const all = await listAliases(db);
  if (!all.some((a) => a.alias === alias)) throw AdminError.notFound('alias');
  return listBindings(db, alias);
}

export async function addBinding(db: Database, alias: string, body: unknown) {
  const input = parse(bindingInput, body);
  const all = await listAliases(db);
  if (!all.some((a) => a.alias === alias)) throw AdminError.notFound('alias');

  // 账户必须存在：外键也会拦，但这样能给出可读错误而非 500
  const account = await getAccount(db, input.accountPk);
  if (!account) throw AdminError.notFound('account');

  const res = await createBinding(db, alias, input);
  if (!res.ok) {
    throw AdminError.duplicate('this account + realModel is already bound to the alias');
  }
  await recordOperation(db, {
    action: 'binding.create',
    target: `alias:${alias}`,
    result: 'ok',
  });
  return res.binding;
}

export async function patchBinding(db: Database, bindingPk: string, body: unknown) {
  const patch = parse(bindingPatch, body);
  const row = await updateBinding(db, bindingPk, patch);
  if (!row) throw AdminError.notFound('binding');
  await recordOperation(db, { action: 'binding.update', target: `binding:${bindingPk}`, result: 'ok' });
  return row;
}

export async function changeBindingStatus(db: Database, bindingPk: string, body: unknown) {
  const { status } = parse(statusPatch, body);
  const ok = await setBindingStatus(db, bindingPk, status);
  if (!ok) throw AdminError.notFound('binding');
  await recordOperation(db, {
    action: `binding.${status === 'active' ? 'enable' : 'disable'}`,
    target: `binding:${bindingPk}`,
    result: 'ok',
  });
  return { bindingPk, status };
}

export async function removeBinding(db: Database, bindingPk: string) {
  const ok = await deleteBinding(db, bindingPk);
  if (!ok) throw AdminError.notFound('binding');
  await recordOperation(db, { action: 'binding.delete', target: `binding:${bindingPk}`, result: 'ok' });

  /**
   * 这里刻意**不**返回 404 也不补默认绑定。
   * 删掉最后一个绑定是合法操作（原型 P5 允许），
   * 后果是"该别名下一旦被请求就 404" —— 那是选路层的正确行为。
   * 在本层制造"至少留一个"的隐式约束，会让删除按钮点了没反应。
   */
  return { deleted: true };
}

export async function reorderAliasBindings(db: Database, alias: string, body: unknown) {
  const { order } = parse(reorderInput, body);
  const all = await listAliases(db);
  if (!all.some((a) => a.alias === alias)) throw AdminError.notFound('alias');

  const before = await listBindings(db, alias);
  const known = new Set(before.map((b) => b.bindingPk));
  const unknown = order.filter((pk) => !known.has(pk));
  // 含陌生 id 直接拒：静默忽略会让前端以为排序成功，实际只挪了一部分
  if (unknown.length > 0) {
    throw AdminError.invalid('order contains ids not bound to this alias', { unknown });
  }

  const rows = await reorderBindings(db, alias, order);
  await recordOperation(db, {
    action: 'binding.reorder',
    target: `alias:${alias}`,
    result: 'ok',
  });
  return rows;
}
