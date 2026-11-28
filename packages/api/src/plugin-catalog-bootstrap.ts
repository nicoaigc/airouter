/**
 * 启用插件时顺带建立模型目录（D-52）。
 *
 * ── 为什么需要这一步 ──
 * 目录的唯一写入点是 `POST /model-catalog/refresh`，**启用不会触发它**。
 * 于是插件刚装好、刚启用时目录必然为空：
 *
 *   · 「智能路由」添加候选拿不到任何模型（下拉是空的）
 *   · 「模型目录」页一片空白
 *   · 启用响应里 `modelsAvailable: []` + `nextStep: '去建别名绑定这些模型'`
 *
 * 使用者看到的是"装好了、启用了、但没有模型"，而真实待办只是
 * "点一下刷新" —— 界面上没有任何地方提示这一点。catpaw 就踩过：
 * 查目录是空的，一度以为是同步坏了，其实只是没刷新过。
 *
 * ── 为什么放在启用路径上是安全的 ──
 * 插件账户走 `modelsFromPlugin()`：先取 `config()` 的静态清单，再交给
 * 插件的 `models()` 用账户凭据增强为实时列表（D-69）。刚启用时通常还没
 * 登录，`authFor` 返回 null，整条路径零外呼、与 D-45 行为一致；已登录的
 * 账户才会问一次上游，而插件各自处理不了 token 时都会回退静态表。
 * 目录建立失败不影响启用本身（见下）。
 *
 * ── 失败不能影响启用结果 ──
 * 启用是**一次授权动作**，目录只是附带产物。目录建失败（插件没注册
 * `models`、`config()` 抛错、账户行读不到）只让 `catalogReady` 为 false，
 * 界面据此提示"去点一次刷新"。把它判成启用失败会让人去查插件代码，
 * 而插件本身是好的。
 *
 * ── 为什么要遍历所有账户，而不是只刷一个 ──
 * 同一个插件可能有多个通道（workbuddy 就有国内版 / 国际版），每条通道
 * 是一个独立账户、各自一份目录。只刷第一个会让后建的通道永远是空目录 ——
 * 表现为"国际版能用、国内版没有模型"，而两个账户都启用得好好的。
 */
import { DEFAULT_PLUGIN_SLOT, getAccount, type Database } from '@airouter/storage';
import { listSuppliers } from '@airouter/admin';
import { modelsFromPlugin, refreshAccountCatalog } from '@airouter/catalog';
import type { RuntimePluginRegistry } from '@airouter/plugins';
import { modelAuthFor } from './plugin-model-auth';
import { pluginSlotContext } from './plugin-slot-context';

export interface CatalogBootstrapInput {
  db: Database;
  pluginId: string;
  /** 热加载**之后**的注册表条目（可能刚被 `ensureLoaded` 填上） */
  runtimeRegistry: RuntimePluginRegistry | null;
  /** 插件声明的 provider 列表（清单里的 `runtime.providers`） */
  providers: string[];
  /** 代码是否真在进程里 —— 没加载就没有实例可读，直接跳过 */
  codeLoaded: boolean;
  /** 声明式插件走的是另一套，调用方用它区分 */
  isRuntime: boolean;
  /** 声明式插件已经算好的模型 id（运行时分支不用它） */
  declaredModelIds: string[];
}

export interface CatalogBootstrapResult {
  /**
   * 本次该报给使用者的模型 id。
   *
   * 运行时走 `config()` 的静态清单，声明式原样返回调用方给的那份。
   * 取第一个 provider：启用时只建了一个账户，多通道各自的目录
   * 由下面的遍历覆盖。
   */
  modelIds: string[];
  /** 是否至少有一个账户的目录成功建立 */
  catalogReady: boolean;
}

export async function bootstrapPluginCatalog(
  input: CatalogBootstrapInput,
): Promise<CatalogBootstrapResult> {
  const { db, pluginId, runtimeRegistry, providers, codeLoaded, isRuntime } = input;

  if (!isRuntime) {
    return { modelIds: input.declaredModelIds, catalogReady: false };
  }

  const plugin = runtimeRegistry?.get(pluginId)?.plugin ?? null;
  /**
   * 报告用的第一份清单也走同一条实时路径，避免与下面逐账户刷出的目录不一致。
   * 这里没有账号上下文，读写都明确落在 default；真正的账号在下面逐账户处理。
   * 不包上下文的话，插件一旦自行续期回写，槽位由宿主隐式猜成 default，
   * 与这里的读取口径虽然碰巧一致，却埋下了"另一个入口读 A 写 default"的串号。
   */
  const modelIds = await pluginSlotContext.run(DEFAULT_PLUGIN_SLOT, () => modelsFromPlugin(
    {
      instanceFor: (p) => plugin?.perProvider.get(p) ?? null,
      authFor: modelAuthFor(db, pluginId, DEFAULT_PLUGIN_SLOT),
    },
    providers[0] ?? '',
  ));

  if (!codeLoaded || !plugin) return { modelIds, catalogReady: false };

  let catalogReady = false;
  const providerType = `plugin:${pluginId}`;
  const owned = (await listSuppliers(db)).filter((s) => s.providerType === providerType);

  for (const acc of owned) {
    const provider = acc.pluginProvider ?? '';
    if (provider === '') continue;
    /**
     * 每个账户用**自己的** provider 取模型表。
     * 拿 `providers[0]` 去刷所有账户，会把国内版的目录写成国际版的模型 ——
     * 选路按模型名投递，那个账户收到自己不认识的模型就 404。
     */
    /**
     * 读凭据和插件续期回写必须是同一个槽位：`models()` 内部可能自行续期，
     * 而 `client.auth.set` 不带账号信息，只认这里的 AsyncLocalStorage 上下文。
     */
    const slot = acc.pluginSlot ?? DEFAULT_PLUGIN_SLOT;
    const ids = await pluginSlotContext.run(slot, () => modelsFromPlugin(
      {
        instanceFor: (p) => plugin.perProvider.get(p) ?? null,
        authFor: modelAuthFor(db, pluginId, slot),
      },
      provider,
    ));
    /** 空清单明确跳过：`refreshAccountCatalog` 会把它当失败，不动目录 */
    if (ids.length === 0) continue;

    const full = await getAccount(db, acc.accountPk).catch(() => null);
    if (!full) continue;

    const r = await refreshAccountCatalog({
      db,
      accountPk: acc.accountPk,
      /** 插件账户的 base_url 是占位值，插件路径下不会被用到 */
      baseUrl: full.anthropicBaseUrl ?? full.openaiBaseUrl ?? 'https://plugin.invalid',
      authStyle: 'bearer',
      secret: '',
      pluginModelIds: ids,
    }).catch(() => null);
    if (r?.ok === true) catalogReady = true;
  }

  return { modelIds, catalogReady };
}
