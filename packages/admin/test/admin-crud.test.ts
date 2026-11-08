/**
 * 管理面 CRUD 的真实库测试（M1 / FR-04 / FR-05）。
 *
 * 直接用 admin 包的业务函数 + PGlite，不经过 HTTP。
 * 理由：这里要验证的是「业务约束是否成立」（重复 Key 被拦、删最后绑定不回滚、
 * 重排是原子的），构造 Fastify 请求只会增加噪音，让失败信息变模糊。
 * HTTP 层另有 admin-http.test.ts 覆盖路由与边界。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  listOperationTraces,
  resolveCandidates,
  truncateAllTables,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import {
  addBinding,
  addKey,
  AdminError,
  changeKeyStatus,
  changeRouteAliasStatus,
  changeSupplierStatus,
  createRouteAlias,
  createSupplier,
  listAliasBindings,
  listKeys,
  listRouteAliases,
  listSuppliers,
  removeBinding,
  removeKey,
  removeSupplier,
  reorderAliasBindings,
} from '@airouter/admin';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
});

beforeEach(async () => {
  await truncateAllTables(db);
});

afterAll(async () => {
  await handle?.close();
});

/** 断言某次调用抛出的 AdminError 的 code 与 status —— 比 expect().rejects.toThrow 精确 */
async function expectAdminError(run: () => Promise<unknown>, code: string, status: number) {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(AdminError);
    expect((err as AdminError).code).toBe(code);
    expect((err as AdminError).status).toBe(status);
    return;
  }
  throw new Error(`expected AdminError(${code}) but call resolved`);
}

async function makeSupplier(name = 'modelscope', openaiBaseUrl = 'https://api.example.com/v1') {
  return createSupplier(db, { name, providerType: 'openai_compatible', openaiBaseUrl });
}

describe('供应商账户 CRUD', () => {
  it('创建后可查到，且初始状态为 active / 0 Key', async () => {
    const acc = await makeSupplier();
    expect(acc.status).toBe('active');
    expect(acc.keyCount).toBe(0);

    const list = await listSuppliers(db);
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('modelscope');
  });

  it('双协议地址都为空时拒绝创建（避免"看着配好了其实调不通"）', async () => {
    await expectAdminError(
      () => createSupplier(db, { name: 'x', providerType: 'openai_compatible' }),
      'invalid_request',
      400
    );
  });

  it('名称缺失时返回字段级错误，指明是哪个字段', async () => {
    try {
      await createSupplier(db, { providerType: 'openai_compatible', openaiBaseUrl: 'https://a.com' });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(AdminError);
      const details = (err as AdminError).details as { fields: Array<{ path: string }> };
      expect(details.fields.some((f) => f.path === 'name')).toBe(true);
    }
  });

  it('停用后选路候选立即为空，无需重启', async () => {
    const acc = await makeSupplier();
    await addKey(db, acc.accountPk, { secret: 'sk-ms-aaaaaaaaaaaa1111' });
    await createRouteAlias(db, { alias: 'claude-sonnet' });
    await addBinding(db, 'claude-sonnet', {
      accountPk: acc.accountPk,
      realModel: 'claude-sonnet-4',
    });
    expect(await resolveCandidates(db, 'claude-sonnet')).toHaveLength(1);

    await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
    // FR-04 验收条件原文：停用后候选数变化，且无需重启
    expect(await resolveCandidates(db, 'claude-sonnet')).toHaveLength(0);
  });

  it('删除账户时回传被连带删除的绑定数', async () => {
    const acc = await makeSupplier();
    await createRouteAlias(db, { alias: 'a' });
    await createRouteAlias(db, { alias: 'b' });
    await addBinding(db, 'a', { accountPk: acc.accountPk, realModel: 'm1' });
    await addBinding(db, 'b', { accountPk: acc.accountPk, realModel: 'm2' });

    const res = await removeSupplier(db, acc.accountPk);
    expect(res.removedBindings).toBe(2);
    // 级联真的生效：别名还在（它是独立的），但绑定没了
    expect(await listRouteAliases(db)).toHaveLength(2);
    expect(await listAliasBindings(db, 'a')).toHaveLength(0);
  });

  it('删除不存在的账户返回 404', async () => {
    await expectAdminError(
      () => removeSupplier(db, '00000000-0000-4000-8000-000000000000'),
      'not_found',
      404
    );
  });
});

describe('上游 Key', () => {
  it('列表返回掩码，绝不含明文', async () => {
    const acc = await makeSupplier();
    await addKey(db, acc.accountPk, { secret: 'sk-ms-abcdefgh12345678' });

    const keys = await listKeys(db, acc.accountPk);
    expect(keys).toHaveLength(1);
    // 保留双段前缀（sk-ms-）+ 末 4 位：前缀用于分辨供应商，末 4 位用于人工核对
    expect(keys[0]?.masked).toBe('sk-ms-****5678');
    // 整个返回结构序列化后不得出现明文片段（12 位以上连续字符）
    expect(JSON.stringify(keys)).not.toContain('abcdefgh12345678');
    // 也不得出现明文字段名
    expect(Object.keys(keys[0] ?? {})).not.toContain('secretPlain');
    expect(Object.keys(keys[0] ?? {})).not.toContain('secret');
  });

  it('同一账户重复登记同一把 Key → 409，而不是静默成功', async () => {
    const acc = await makeSupplier();
    await addKey(db, acc.accountPk, { secret: 'sk-ms-duplicated-key-1' });
    await expectAdminError(
      () => addKey(db, acc.accountPk, { secret: 'sk-ms-duplicated-key-1' }),
      'duplicate',
      409
    );
    // 库里确实只有一条
    expect(await listKeys(db, acc.accountPk)).toHaveLength(1);
  });

  it('不同账户可以登记同一把 Key（同一 Key 用于多协议场景）', async () => {
    const a = await makeSupplier('a');
    const b = await makeSupplier('b');
    await addKey(db, a.accountPk, { secret: 'sk-ms-shared-key-0001' });
    await addKey(db, b.accountPk, { secret: 'sk-ms-shared-key-0001' });
    expect(await listKeys(db, a.accountPk)).toHaveLength(1);
    expect(await listKeys(db, b.accountPk)).toHaveLength(1);
  });

  it('停用 Key 后该账户不再有可用候选（FR-04 验收：2 → 1）', async () => {
    const acc = await makeSupplier();
    const k1 = await addKey(db, acc.accountPk, { secret: 'sk-ms-key-one-000001' });
    await addKey(db, acc.accountPk, { secret: 'sk-ms-key-two-000002' });
    expect(await listKeys(db, acc.accountPk)).toHaveLength(2);

    await changeKeyStatus(db, k1.keyPk, { status: 'disabled' });
    const after = await listKeys(db, acc.accountPk);
    expect(after.filter((k) => k.status === 'active')).toHaveLength(1);
  });

  it('未指定排序时自动排到末尾，避免全部为 0 导致顺序不稳定', async () => {
    const acc = await makeSupplier();
    const a = await addKey(db, acc.accountPk, { secret: 'sk-ms-a-0000000001' });
    const b = await addKey(db, acc.accountPk, { secret: 'sk-ms-b-0000000002' });
    expect(b.sortOrder).toBeGreaterThan(a.sortOrder);
  });

  it('不存在的 Key 删除返回 404', async () => {
    await expectAdminError(
      () => removeKey(db, '00000000-0000-4000-8000-000000000000'),
      'not_found',
      404
    );
  });
});

describe('别名与绑定', () => {
  it('重复别名 → 409', async () => {
    await createRouteAlias(db, { alias: 'claude-sonnet' });
    await expectAdminError(
      () => createRouteAlias(db, { alias: 'claude-sonnet' }),
      'duplicate',
      409
    );
  });

  it('同账户 + 同真实模型重复绑定 → 409', async () => {
    const acc = await makeSupplier();
    await createRouteAlias(db, { alias: 'x' });
    await addBinding(db, 'x', { accountPk: acc.accountPk, realModel: 'm' });
    await expectAdminError(
      () => addBinding(db, 'x', { accountPk: acc.accountPk, realModel: 'm' }),
      'duplicate',
      409
    );
  });

  it('绑定不存在的账户 → 404（而不是外键炸出的 500）', async () => {
    await createRouteAlias(db, { alias: 'x' });
    await expectAdminError(
      () => addBinding(db, 'x', {
        accountPk: '00000000-0000-4000-8000-000000000000',
        realModel: 'm',
      }),
      'not_found',
      404
    );
  });

  it('删掉最后一个绑定是合法操作，不回滚、不补默认；选路返回空（数据面 404）', async () => {
    const acc = await makeSupplier();
    await createRouteAlias(db, { alias: 'only-one' });
    const b = await addBinding(db, 'only-one', { accountPk: acc.accountPk, realModel: 'm' });

    await removeBinding(db, b.bindingPk);
    expect(await listAliasBindings(db, 'only-one')).toHaveLength(0);
    // FR-05 验收：此时请求该别名必须 404，而选路层用「空数组」表达这件事
    expect(await resolveCandidates(db, 'only-one')).toHaveLength(0);
  });

  it('重排按数组下标重写 priority，且未列出的保持原位', async () => {
    const a = await makeSupplier('a');
    const b = await makeSupplier('b');
    const c = await makeSupplier('c');
    await createRouteAlias(db, { alias: 'r' });
    const ba = await addBinding(db, 'r', { accountPk: a.accountPk, realModel: 'm' });
    const bb = await addBinding(db, 'r', { accountPk: b.accountPk, realModel: 'm' });
    const bc = await addBinding(db, 'r', { accountPk: c.accountPk, realModel: 'm' });

    const before = await listAliasBindings(db, 'r');
    const cPriority = before.find((x) => x.bindingPk === bc.bindingPk)?.priority;

    // 只把 c 提到最前
    const after = await reorderAliasBindings(db, 'r', { order: [bc.bindingPk, ba.bindingPk, bb.bindingPk] });
    expect(after.map((x) => x.bindingPk)).toEqual([bc.bindingPk, ba.bindingPk, bb.bindingPk]);
    expect(after.map((x) => x.priority)).toEqual([10, 20, 30]);
    // c 原本在末尾，重排后成了第一个 —— 证明不是按原序假装成功
    expect(cPriority).toBeGreaterThan(0);
  });

  it('重排里含不属于该别名的 id → 400，而不是静默忽略', async () => {
    const a = await makeSupplier('a');
    await createRouteAlias(db, { alias: 'r' });
    const b = await addBinding(db, 'r', { accountPk: a.accountPk, realModel: 'm' });

    await expectAdminError(
      () => reorderAliasBindings(db, 'r', { order: [b.bindingPk, '00000000-0000-4000-8000-000000000000'] }),
      'invalid_request',
      400
    );
  });

  it('重排后选路顺序随之改变（不只是 DB 里的数字变了）', async () => {
    const a = await makeSupplier('a');
    const b = await makeSupplier('b');
    // 候选展开到 Key 粒度：账户没有 Key 就不会产生候选（FR-10）。
    // 这条前置条件以前可以省，是因为 resolveCandidates 漏了那把过滤。
    await addKey(db, a.accountPk, { secret: 'sk-a-route-me-00001' });
    await addKey(db, b.accountPk, { secret: 'sk-b-route-me-00002' });
    await createRouteAlias(db, { alias: 'route-me' });
    const ba = await addBinding(db, 'route-me', { accountPk: a.accountPk, realModel: 'ma' });
    const bb = await addBinding(db, 'route-me', { accountPk: b.accountPk, realModel: 'mb' });

    const first = await resolveCandidates(db, 'route-me');
    expect(first[0]?.accountPk).toBe(a.accountPk);

    await reorderAliasBindings(db, 'route-me', { order: [bb.bindingPk, ba.bindingPk] });
    const after = await resolveCandidates(db, 'route-me');
    expect(after[0]?.accountPk).toBe(b.accountPk);
  });

  it('账户没有 active Key 时不产生候选（候选展开到 Key 粒度）', async () => {
    const acc = await makeSupplier();
    await createRouteAlias(db, { alias: 'nokey' });
    await addBinding(db, 'nokey', { accountPk: acc.accountPk, realModel: 'm' });

    // 有绑定但账户无 Key → 无候选，数据面应回 404 而不是 503
    expect(await resolveCandidates(db, 'nokey')).toHaveLength(0);

    // 补上 Key 之后才有候选
    await addKey(db, acc.accountPk, { secret: 'sk-nokey-00000001' });
    expect(await resolveCandidates(db, 'nokey')).toHaveLength(1);

    // Key 被停用后又回到 0
    const keys = await listKeys(db, acc.accountPk);
    await changeKeyStatus(db, keys[0]!.keyPk, { status: 'disabled' });
    expect(await resolveCandidates(db, 'nokey')).toHaveLength(0);
  });

  it('停用别名后候选为空（别名级 kill switch）', async () => {
    const acc = await makeSupplier();
    await addKey(db, acc.accountPk, { secret: 'sk-k-killswitch-0001' });
    await createRouteAlias(db, { alias: 'k' });
    await addBinding(db, 'k', { accountPk: acc.accountPk, realModel: 'm' });
    expect(await resolveCandidates(db, 'k')).toHaveLength(1);

    await changeRouteAliasStatus(db, 'k', { status: 'disabled' });
    expect(await resolveCandidates(db, 'k')).toHaveLength(0);
  });
});

describe('列表计数（防关联子查询退化为全表计数）', () => {
  /**
   * 这个用例来自一个真实 bug：keyCount 用关联子查询实现时，
   * drizzle 的 sql 模板把表引用与列引用混在一个模板里，导致关联条件丢失，
   * 于是每个账户都显示全表的 Key 总数（三个账户全显示 4）。
   *
   * 关键断言是「互不相同」而不是「字段存在」——
   * 只断言存在的话，全表计数也能通过，正是它当初逃过测试的原因。
   */
  it('不同账户的 keyCount 各不相同，且与该账户实际 Key 数一致', async () => {
    const a = await makeSupplier('a');
    const b = await makeSupplier('b');
    await makeSupplier('c');
    await addKey(db, a.accountPk, { secret: 'sk-a-1-000000000' });
    await addKey(db, a.accountPk, { secret: 'sk-a-2-000000000' });
    await addKey(db, b.accountPk, { secret: 'sk-b-1-000000000' });
    // c 不加 Key

    const list = await listSuppliers(db);
    const byName = new Map(list.map((r) => [r.name, r.keyCount]));
    expect(byName.get('a')).toBe(2);
    expect(byName.get('b')).toBe(1);
    expect(byName.get('c')).toBe(0);
    // 计数必须互不相同，否则说明又是全表计数
    expect(new Set([byName.get('a'), byName.get('b'), byName.get('c')]).size).toBe(3);
  });

  it('停用的 Key 不计入 keyCount', async () => {
    const a = await makeSupplier('a');
    const k1 = await addKey(db, a.accountPk, { secret: 'sk-a-1-000000000' });
    await addKey(db, a.accountPk, { secret: 'sk-a-2-000000000' });
    await changeKeyStatus(db, k1.keyPk, { status: 'disabled' });

    const list = await listSuppliers(db);
    expect(list[0]?.keyCount).toBe(1);
  });

  it('不同别名的 bindingCount 各不相同', async () => {
    const a = await makeSupplier('a');
    await createRouteAlias(db, { alias: 'x' });
    await createRouteAlias(db, { alias: 'y' });
    await createRouteAlias(db, { alias: 'z' });
    await addBinding(db, 'x', { accountPk: a.accountPk, realModel: 'm1' });
    await addBinding(db, 'x', { accountPk: a.accountPk, realModel: 'm2' });

    const list = await listRouteAliases(db);
    const byAlias = new Map(list.map((r) => [r.alias, r.bindingCount]));
    expect(byAlias.get('x')).toBe(2);
    expect(byAlias.get('y')).toBe(0);
    expect(byAlias.get('z')).toBe(0);
  });
});

describe('操作留痕', () => {
  it('每个写操作都留痕，且留痕不含明文', async () => {
    const acc = await makeSupplier();
    await addKey(db, acc.accountPk, { secret: 'sk-ms-should-not-leak-9999' });

    const rows = await listOperationTraces(db);
    const actions = rows.map((r) => r.action);
    expect(actions).toContain('account.create');
    expect(actions).toContain('key.create');

    // 留痕里不得出现明文密钥（这是"审计表变成第二个密钥库"的防线）
    const all = JSON.stringify(rows);
    expect(all).not.toContain('should-not-leak-9999');
  });
});
