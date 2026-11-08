/**
 * 演示数据（**默认不启用**）。
 *
 * 为什么单独成文件而不是留在 `dev-fullstack.ts` 里：
 * 一个"看起来有内容"的界面很容易被误认为"系统里有真实数据"。
 * 之前的版本每次启动都写这批数据，于是使用者打开看板看到
 * 3 个供应商、6 条请求，第一反应是"这些是哪来的"——
 * 那说明默认值就选错了。演示数据应当是**显式索取**的。
 *
 * 启用方式：`pnpm dev:full --seed`
 *
 * 需要它有内容的场合只有两处：
 *   1. 手工看界面各分支（停用账户、双协议、多 Key、失败请求）
 *   2. `scripts/verify/web-e2e.mjs` —— 它断言"初始有 3 行"、
 *      首个候选是 modelscope，没有这批数据就跑不了
 *
 * 这批数据**全部是虚构的**：BaseURL 用真实域名（为了看起来合理），
 * 但密钥是 `sk-*-demo-*` 形式的假串，请求上游必然 401/网络错误。
 */
import {
  createSupplier,
  addKey,
  listSuppliers,
  createRouteAlias,
  addBinding,
  createClientKey,
} from '@airouter/admin';
import {
  writeRequestLog,
  incrementRequestStats,
  type Database,
} from '@airouter/storage';

export interface SeedResult {
  clientKeySecret: string;
  accounts: { name: string; accountPk: string }[];
}

/**
 * 持久化库里是否已有业务数据。
 *
 * 内存库每次启动都是空的，不存在重复 seed 的问题；但 `pnpm dev:local`
 * 会把 PGlite 落盘，第二次启动再 seed 就会撞 `name` 唯一约束。
 * 与其让启动崩在一个看不懂的 duplicate key，不如显式跳过并说明原因。
 */
export async function hasSeedData(db: Database): Promise<boolean> {
  return (await listSuppliers(db)).length > 0;
}

export async function seedDemo(db: Database): Promise<SeedResult> {
  /* ── 供应商：覆盖界面上的三个分支 ── */
  const a = await createSupplier(db, {
    name: 'modelscope',
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://api.modelscope.cn/v1',
  });
  await addKey(db, a.accountPk, { secret: 'sk-ms-demo-aaaa1111', alias: '主 Key' });
  await addKey(db, a.accountPk, { secret: 'sk-ms-demo-bbbb2222', alias: '备用' });

  // 双协议账户：验证 anthropicBaseUrl 那一列的展示
  const b = await createSupplier(db, {
    name: 'cursor-subscription',
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://api.cursor.sh/v1',
    anthropicBaseUrl: 'https://api.cursor.sh',
  });
  await addKey(db, b.accountPk, { secret: 'sk-cs-demo-cccc3333' });

  // 停用账户：验证状态列的 disabled 样式与"不参与选路"
  const c = await createSupplier(db, {
    name: 'kimi',
    providerType: 'openai_compatible',
    openaiBaseUrl: 'https://api.moonshot.cn/v1',
    status: 'disabled',
  });
  await addKey(db, c.accountPk, { secret: 'sk-km-demo-dddd4444' });

  /* ── 别名与绑定 ── */
  await createRouteAlias(db, { alias: 'claude-sonnet' });
  await addBinding(db, 'claude-sonnet', { accountPk: a.accountPk, realModel: 'claude-sonnet-4', priority: 10 });
  await addBinding(db, 'claude-sonnet', { accountPk: b.accountPk, realModel: 'claude-sonnet-4-20250514', priority: 20 });

  await createRouteAlias(db, { alias: 'gpt-4o' });
  await addBinding(db, 'gpt-4o', { accountPk: a.accountPk, realModel: 'gpt-4o', priority: 10 });

  const ck = await createClientKey(db, { name: 'claude-code' });

  /**
   * ── 历史日志与用量 ──
   *
   * 刻意只写"看起来像真实流量"的形状：一条失败 + 五条成功，
   * 这样成功率会显示 83.3% 而不是 100% ——
   * 一个 100% 的演示数据反而看不到告警样式。
   *
   * 注意这些行走的是**真实写入路径**（writeRequestLog / incrementRequestStats），
   * 不是直接 insert。所以 is_success 会由 statusCode 正确推导，
   * 演示数据与真实数据的口径完全一致 —— 这本身也是一次口径检查。
   */
  for (let i = 0; i < 6; i++) {
    const at = new Date(Date.now() - i * 60_000);
    await writeRequestLog(db, {
      traceId: `demo-${i}`,
      startedAt: at,
      endedAt: new Date(at.getTime() + 420 + i * 30),
      statusCode: i === 3 ? 503 : 200,
      inputTokens: 820 + i * 100,
      outputTokens: 240 + i * 20,
      cachedTokens: i * 30,
      keyPk: null,
      clientKeyPk: null,
      fallbackCount: i === 3 ? 2 : 0,
      errorSource: i === 3 ? 'all_failed' : null,
      converterVersion: null,
      idempotencyKey: null,
      usageMode: 'native',
      pluginId: null,
      shape: { msgCount: 3 + i, roles: 's,u,a', bodyBytes: 1400 + i * 200, hasImage: false, toolCount: 0 },
    });
    // 失败请求不进用量桶（与真实数据面行为一致）
    if (i !== 3) {
      await incrementRequestStats(db, {
        bucketUtc: at,
        model: 'claude-sonnet',
        accountPk: a.accountPk,
        clientKeyPk: '00000000-0000-4000-8000-000000000001',
        keyPk: '00000000-0000-4000-8000-000000000002',
        usageMode: 'native',
        success: true,
        inputTokens: 820 + i * 100,
        outputTokens: 240 + i * 20,
        cachedTokens: i * 30,
        latencyMs: 420 + i * 30,
      });
    }
  }

  return {
    clientKeySecret: ck.secret,
    accounts: [
      { name: 'modelscope', accountPk: a.accountPk },
      { name: 'cursor-subscription', accountPk: b.accountPk },
      { name: 'kimi', accountPk: c.accountPk },
    ],
  };
}
