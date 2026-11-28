/**
 * 插件热加载（D-38）：把「已授权、但代码还没进进程」的插件补加载进来。
 *
 * ── 为什么以前只能重启 ──
 * `loadRuntimePluginsFromDir` 只在 buildApp 时跑一次。安装落盘之后启动集合
 * 已经用掉，于是新插件在注册表里只有一份 `plugin: null` 的占位条目：
 * 列表显示「已启用 · 待重启」，登录端点报 `not enabled`，登录方式列表是空的。
 * 使用者能建账号、能点登录，但永远 404 —— 这三件事其实是同一个根因。
 *
 * ── 为什么现在可以就地加载 ──
 * 旧注释把「新增」和「替换」混为一谈了。Node 确实无法 unloading 已 import 的
 * ESM，所以**覆盖安装**（同 id 已有 `plugin` 实例）绝不能换代码；但一个从未
 * 加载过的新 id 只是往 Map 里 `set` 一条新 entry：
 *   · `findByProvider` 多一个可选项，已有结果不受影响；
 *   · 在途请求手里握着的 fetch 是旧实例产出的，不会被替换；
 *   · `get(id)` 从 null 变成实例，是单调变好，不存在旧引用失效。
 * 因此 `ensureLoaded` 只在 `entry.plugin === null` 时动手，命中即返回。
 *
 * ── 安全边界（这三条一条都不能省）──
 * ① **DB 授权是唯一凭据**：`plugin_registry.enabled=true` 是使用者在启用端点
 *    勾过 `acknowledgedCode` 之后写下的。没有这一行，任何 GET 都不得把第三方
 *    代码 import 进进程 —— 否则「打开插件页」就等于执行了磁盘上任意文件。
 * ② **指纹钉死**：比对 DB `fingerprint` 与磁盘清单 `runtime.sha256` 前 16 位。
 *    只验 enabled 会放过「授权了 A 版本、磁盘被换成 B 版本」的偷换；
 *    `loadRuntimePlugin` 内部还会再校验「文件哈希 == 清单 sha256」，两道合起来
 *    保证执行的就是当初被确认过的那份字节。
 * ③ **不扩大授权面**：这里不写库、不改 enabled、不建临时信任，只把已授权代码
 *    补进内存。GET 请求触发加载不产生新的授权，只是兑现既有决定。
 *
 * ── 覆盖安装与卸载 ──
 * 安装 commit 会把 `enabled` 撤成 false，因此覆盖后不会被这里重新加载；
 * 已卸载的 entry 带 `uninstalledAt`，一律拒绝。两者仍需重启，界面如实显示。
 */
import { join } from 'node:path';
import { addExternalKey } from '@airouter/admin';
import {
  loadRuntimePlugin,
  pluginProviderType,
  type RuntimeHost,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import {
  DEFAULT_PLUGIN_SLOT,
  clearPluginCredential,
  createAccount,
  getPluginCredential,
  listAccounts,
  listPluginCredentials,
  listPluginRegistry,
  setAccountPluginProvider,
  setAccountPluginSlot,
  setPluginCredential,
  type Database,
} from '@airouter/storage';
import type { PluginManifest } from '@airouter/contracts';
import { readValidatedManifest, runtimeRootOf } from './plugin-disk';

export type HotLoadStatus =
  | 'already_loaded'
  | 'loaded'
  | 'not_authorized'
  | 'uninstalled'
  | 'fingerprint_mismatch'
  | 'stale_code'
  | 'missing_on_disk'
  | 'failed';

export interface HotLoadResult {
  ok: boolean;
  status: HotLoadStatus;
  /** 失败时给界面/日志的原因，成功时省略 */
  reason?: string;
  /** 本次顺带补齐的供应商账户数（只在真的执行了 import 时可能 > 0） */
  accountsCreated?: number;
}

export interface PluginHotLoader {
  ensureLoaded(pluginId: string): Promise<HotLoadResult>;
}

/**
 * 与启动时 `loadRuntimePluginsFromDir` 的 host 参数逐字同形。
 * `runtime.ts` 那侧把 auth 声明成带索引签名的 `RuntimeAuth`，两处运行时
 * 形状一致、静态类型不同；只在调用 `loadRuntimePlugin` 的那一行收窄一次。
 */
export interface HotLoaderHost {
  auth: { set: (provider: string, auth: Record<string, unknown>) => Promise<void> };
}

export interface HotLoaderOptions {
  db: Database;
  runtimeRegistry: RuntimePluginRegistry;
  pluginDir: string;
  /** 与启动时 `loadRuntimePluginsFromDir` 用的是**同一个** host 实例 */
  host: HotLoaderHost;
  log?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
}

/**
 * 供应商记录自愈：已授权的插件若**一个账户都没有**，按声明的 provider
 * 补建 default 槽位账户。
 *
 * 「已启用却零账户」是坏状态：候选展开是「账户 + Key」粒度，没有账户就永远
 * 进不了选路，界面却显示插件 ready。启用端点本来会建账户，但历史数据可能
 * 因为误删、清库、早期版本升级而缺行 —— 插件加载成功正是补它的时机。
 *
 * 只在**零账户**时补，不逐 provider 补齐：使用者在插件页删掉某个账号是合法
 * 操作，若每刷新一次就把它加回来，等于把删除按钮做成假的。
 */
export async function ensurePluginAccounts(
  db: Database,
  pluginId: string,
  manifest: PluginManifest,
  log?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  },
): Promise<number> {
  const providerType = pluginProviderType(pluginId);
  const existing = (await listAccounts(db)).filter((a) => a.providerType === providerType);

  const firstHost = manifest.permissions.allowedOutboundHosts[0];
  const baseUrl = firstHost ? `https://${firstHost}` : 'https://runtime-plugin.invalid';
  const declared = manifest.runtime?.providers ?? [];

  /**
   * ── 账户的 provider 必须对齐清单（D-42）──
   *
   * 现场：minimax 的清单 provider 从 `mini-max-code` 修成 `minimax-code` 之后，
   * 账户行仍写着旧名。两个名字都指向同一个通道，但**字符串不同**：
   *
   *   · 登录抽屉拿到 `initialProvider = 'mini-max-code'`，它不在 `state.methods` 里
   *     → 兜底选成 `minimax-code`；而下拉框因 `initialProvider` 有值被锁定，
   *     使用者无法纠正。凭据于是写到 `(minimax-code, default)`。
   *   · 账户视图读的是 `(mini-max-code, default)` → **永远读不到那份凭据**。
   *   · 候选展开按账户的 `plugin_provider` 取 token → 同样取不到。
   *
   * 表现就是「账号建好了、登录也走完了，回来还是待登录」——而每一步都不报错。
   *
   * ── 用什么判据认定"同一个通道" ──
   * 不能只看字符串相等，那正是失效的那一格。用归一形态（去掉 `-` / `_` / `.`
   * 再小写）比对：`mini-max-code` 与 `minimax-code` 归一后相同，
   * 而 `minimax-code` 与 `minimax-code-global` 归一后依然不同 —— 不会把
   * 国内/国际两个通道搞混。
   *
   * 只在**唯一命中**时改写。有多个同形声明时不动，因为那时候无法判断
   * 账户到底该绑哪个，猜错会让凭据接到另一个通道上。
   * 命不中任何声明时也不动：那可能是插件刚换了 provider 列表，
   * 静默改写会把使用者的配置抹掉。
   */
  const norm = (s: string): string => s.replace(/[-_.]/g, '').toLowerCase();
  const declaredByShape = new Map<string, string>();
  for (const p of declared) {
    const k = norm(p);
    /* 同形多声明 → 记成空串，表示"别猜" */
    declaredByShape.set(k, declaredByShape.has(k) ? '' : p);
  }
  /** 把旧名字映射到清单里的规范名；映射不出来就返回 null（不动） */
  function canonicalProvider(bound: string): string | null {
    if (declared.includes(bound)) return bound;
    const hit = declaredByShape.get(norm(bound));
    return hit ? hit : null;
  }

  let realigned = 0;
  for (const a of existing) {
    if (!a.pluginProvider) continue;
    const target = canonicalProvider(a.pluginProvider);
    if (!target || target === a.pluginProvider) continue;
    await setAccountPluginProvider(db, a.accountPk, target);
    a.pluginProvider = target;
    realigned += 1;
  }
  if (realigned > 0) {
    log?.info(
      { pluginId, realigned },
      '[plugins] 账户的 provider 名已对齐到清单（旧名写法不一致会让凭据永远取不到）',
    );
  }

  /**
   * 把凭据也挪到规范 provider 名下。
   *
   * 只改账户不改凭据，会出现账户说 `(minimax-code, default)`、
   * 凭据还在 `(mini-max-code, default)` —— 仍然是取不到，只是换了个方向。
   * 这里逐条把旧名下的凭据重新写一份到新名下，再删旧的。
   */
  const credsNow = await listPluginCredentials(db, pluginId);
  for (const c of credsNow) {
    const target = canonicalProvider(c.provider);
    if (!target || target === c.provider) continue;
    const slot = c.slot ?? DEFAULT_PLUGIN_SLOT;
    const full = await getPluginCredential(db, pluginId, c.provider, slot);
    if (!full) continue;
    await setPluginCredential(db, {
      pluginId,
      provider: target,
      slot,
      accessToken: full.accessToken,
      refreshToken: full.refreshToken,
      expiresAt: full.expiresAt,
      accountId: full.accountId,
      meta: full.meta,
    });
    await clearPluginCredential(db, pluginId, c.provider, slot);
  }

  /**
   * ── 孤儿凭据：有 token 但没有账号当容器（D-41）──
   *
   * 「账号是容器、登录挂在账号上」这条不只在界面上成立，数据层也必须成立。
   * 现场：`autoclaw` 有 `plugin_credentials(autoclaw-cn, default)` 且 `hasAccess=true`，
   * 但 `accounts` 里一条 `plugin:autoclaw` 都没有 —— 凭据存在，却没有账号作为它的容器。
   *
   * 后果分两层：① 界面报「0 个账号 · 已登录 0 个」，可凭据明明可用，
   * 于是使用者被引导去"重新登录"，而真实问题是没有账号；
   * ② 候选展开是「账户 + Key」粒度，没有账号 = 永远进不了选路，
   * 那份 token 一次也用不上。
   *
   * 所以这里**先给孤儿凭据补账号**。
   * 只补凭据实际存在的那个 provider + 槽位，不凭空造别的。
   */
  let created = 0;
  const haveSlot = new Set(
    existing
      .filter((a) => a.pluginProvider)
      .map((a) => `${a.pluginProvider}\u0000${a.pluginSlot ?? DEFAULT_PLUGIN_SLOT}`),
  );
  const creds = await listPluginCredentials(db, pluginId);
  for (const c of creds) {
    const slot = c.slot ?? DEFAULT_PLUGIN_SLOT;
    if (haveSlot.has(`${c.provider}\u0000${slot}`)) continue;
    const acc = await createAccount(db, {
      name: `plugin:${pluginId}（已登录）`,
      providerType,
      openaiBaseUrl: baseUrl,
    });
    if (!acc) continue;
    await addExternalKey(db, acc.accountPk, '', 'plugin credential');
    await setAccountPluginProvider(db, acc.accountPk, c.provider);
    await setAccountPluginSlot(db, acc.accountPk, slot);
    haveSlot.add(`${c.provider}\u0000${slot}`);
    created += 1;
  }

  /**
   * ── 到此为止：**不再按 provider 批量建号**（D-43）──
   *
   * D-37 曾在这里"零账号时按每个声明的 provider 各建一条"，本意是让双通道
   * 插件的两条通道都能进选路。但那是**替使用者选通道**：minimax 声明了
   * 「国内 + 国际」两个 provider，启用后立刻多出两条账号，其中一条他不用，
   * 还得手工删掉。
   *
   * 「账号是容器，登录挂在账号上」（D-41）的推论是容器由使用者创建 ——
   * 用哪个通道、建几个，只有他知道。所以零账号时**一条也不建**，
   * 界面的 `nextAction` 会指向「新增账号」，那里让他自己选通道。
   *
   * 保留的两条自动路径都是"有事实依据"的，不是猜测：
   *   · 孤儿凭据补容器（上面）：已有 token 说明他确实登录过；
   *   · 账户改名对齐（前面）：库里已有账户，只是名字旧了。
   */
  return created;
}

/**
 * 给"修复前登录"的凭据补 `authType` 标记（D-58）。
 *
 * ── 为什么需要这一步 ──
 * `authType` 决定 `toRuntimeAuth` 给插件的 `auth.type` 是 `'oauth'` 还是
 * `'api'`。API-key 系插件（当前只有 astudio）的 `loader()` / `usage()` /
 * `models()` 第一行都是 `if (auth?.type !== "api" || !auth.key) return {}` ——
 * 标记缺失时它们把自己判成未登录，额度恒为空对象、投递恒 `no_fetch`。
 *
 * 而 `authType` 是从**登录时的 `method.type`** 记下来的，所以在这个字段
 * 存在之前登录的账号，库里永远没有它 —— 重新登录才能补。
 * 让使用者为了一个内部标记去重登一次，是把实现细节的代价转嫁给他。
 *
 * ── 判据为什么是 `metadata` 而不是别的 ──
 * 只有 API-key 系插件会用 `metadata` 承载"凭据之外的账号面材料"
 * （astudio 在里面放 Cookie 会话，供 usage / checkin 用）。
 * OAuth 系插件的附加字段一律平铺（`device_id` / `source` / `userId`），
 * 从不嵌套 `metadata`。所以：
 *
 *   meta.metadata 存在 + authType 缺失  →  来自一次旧版登录的 API-key 凭据
 *
 * ⚠️ 这个判据是**约定**，不是类型约束。所以只在两个条件同时成立时才补，
 * 且**只补不删**：任何已有 `authType` 的行原样不动。判错的后果是某个
 * OAuth 插件被当成 api 型（它会因为 `!auth.key` 守卫仍然拿到 token，
 * 行为退化但不崩），比"额度永远查不到"轻。
 */
export async function backfillAuthType(
  db: Database,
  pluginId: string,
  log?: { info: (obj: Record<string, unknown>, msg: string) => void },
): Promise<number> {
  const creds = await listPluginCredentials(db, pluginId);
  let patched = 0;
  for (const c of creds) {
    const slot = c.slot ?? DEFAULT_PLUGIN_SLOT;
    const full = await getPluginCredential(db, pluginId, c.provider, slot);
    if (!full) continue;
    const meta = full.meta ?? null;
    /* 已有标记（无论值是什么）一律不动 —— 自愈只能补，不能改写既有判断 */
    if (!meta || meta.authType !== undefined) continue;
    /* 没有任何 metadata 的行不动：那是 OAuth 系插件的正常形状 */
    if (meta.metadata === undefined || meta.metadata === null) continue;
    await setPluginCredential(db, {
      pluginId,
      provider: c.provider,
      slot,
      accessToken: full.accessToken,
      refreshToken: full.refreshToken,
      expiresAt: full.expiresAt,
      accountId: full.accountId,
      meta: { ...meta, authType: 'api' },
    });
    patched += 1;
  }
  if (patched > 0) {
    log?.info(
      { pluginId, patched },
      '[plugins] 已给旧版登录的 API-key 凭据补 authType 标记（否则额度/投递会判成未登录）',
    );
  }
  return patched;
}

/**
 * 批量补写：启动加载完成后对全部已加载插件跑一遍。
 *
 * 独立成一个入口而不是让 `app.ts` 自己写 for 循环 + try/catch：
 * `app.ts` 已经 800 行贴顶（门禁硬限），而这段逻辑与 `backfillAuthType`
 * 同属"存量数据修补"，放一起才找得到。逐个插件吞掉异常 ——
 * 一个插件的凭据行有问题，不该让其它插件的修补也停掉。
 */
export async function backfillAuthTypesFor(
  db: Database,
  pluginIds: readonly string[],
  log?: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    warn: (obj: Record<string, unknown>, msg: string) => void;
  },
): Promise<number> {
  let total = 0;
  for (const id of pluginIds) {
    try {
      total += await backfillAuthType(db, id, log);
    } catch (err) {
      log?.warn({ pluginId: id, err: (err as Error).message }, '[plugins] authType 补写失败（不影响启动）');
    }
  }
  return total;
}

export function createPluginHotLoader(opts: HotLoaderOptions): PluginHotLoader {
  const { db, runtimeRegistry, pluginDir, host, log } = opts;
  const root = runtimeRootOf(pluginDir);
  /** 同一 id 的并发请求只 import 一次；成功失败都释放，不留永久闸门 */
  const inflight = new Map<string, Promise<HotLoadResult>>();

  async function doLoad(pluginId: string): Promise<HotLoadResult> {
    const entry = runtimeRegistry.get(pluginId);
    /* 双检：排队等待期间可能已被另一个请求加载好了 */
    if (entry?.uninstalledAt) {
      return { ok: false, status: 'uninstalled', reason: 'plugin was uninstalled; restart required' };
    }

    /* 闸门①：授权源只看 DB，env 不参与 —— 与启动求解的「DB 覆盖 env」同口径 */
    const row = (await listPluginRegistry(db)).find((r) => r.pluginId === pluginId) ?? null;
    if (!row || !row.enabled) {
      return {
        ok: false,
        status: 'not_authorized',
        reason: 'plugin is not enabled; enable it in the plugin list first',
      };
    }

    /**
     * ── 覆盖安装的谎报防线 ──
     *
     * 同 id 已有代码实例时，Node 换不掉它。若 DB 里钉的哈希（commit 写的
     * **新**文件）与内存 entry 的清单（**旧**文件）不同，此时若回
     * `already_loaded`，启用接口会显示"已生效"，而实际投递仍走旧代码 ——
     * 这正是 D-34 用四维状态模型要消灭的那种谎报。必须回 `stale_code`。
     */
    if (entry?.plugin) {
      const memorySha = entry.manifest.runtime?.sha256 ?? '';
      const stale = Boolean(row.fingerprint && memorySha
        && row.fingerprint !== memorySha.slice(0, 16));
      if (stale) {
        return {
          ok: false,
          status: 'stale_code',
          reason: '插件文件已被覆盖，但进程里仍是旧版代码；Node 无法卸下已载入的模块，必须重启服务',
        };
      }
      /**
       * ── 入口没变但**声明的 provider 变了** ──
       *
       * 典型场景：早期版本把 `MiniMaxCode` 切成 `mini-max-code`，修好推断逻辑后
       * 清单变成 `minimax-code`，而入口文件一个字节都没动。
       * 此时若回 `already_loaded`，进程里仍是按旧 provider 实例化的对象：
       * 插件加载"成功"、`/auth` 的 `loaded=true`，但 `methodsOf` 比对
       * `auth.provider === provider` 失败后返回空数组 —— 界面说"不支持登录"。
       *
       * 内存指纹与磁盘不可能不同（上面已排除 stale），所以要**再读一次磁盘清单**
       * 比对声明。声明变了就是必须重启才能换的一类，如实说出来，
       * 而不是让使用者对着一个"已加载但不给登录方式"的插件猜。
       */
      const memoryProviders = entry.manifest.runtime?.providers ?? [];
      const diskNow = await readValidatedManifest(root, pluginId);
      if (diskNow.ok) {
        const diskProviders = diskNow.manifest.runtime?.providers ?? [];
        const sameProviders = memoryProviders.length === diskProviders.length
          && [...memoryProviders].sort().every((p, i) => p === [...diskProviders].sort()[i]);
        if (!sameProviders) {
          return {
            ok: false,
            status: 'stale_code',
            reason: `清单声明的 provider 已改为 ${diskProviders.join(', ') || '（空）'}，`
              + `但进程里仍是按 ${memoryProviders.join(', ') || '（空）'} 实例化的旧对象；`
              + 'provider 决定登录方式与选路通道，Node 无法卸下已载入的模块，必须重启服务',
          };
        }
      }
      /**
       * ── `already_loaded` 也必须补容器（D-41）──
       *
       * 这条捷径原先直接 `return`，于是「凭据存在但没有账号」的孤儿状态
       * 永远不会被修：账号补齐只挂在"刚加载成功"那条分支上，而
       * `autoclaw` 每次启动就已加载 → 每次都走这里 → 每次都跳过补齐。
       *
       * 现场证据：`autoclaw` 有 `plugin_credentials(autoclaw-cn, default)`
       * 且 `hasAccess=true`，但 `accounts` 里一条 `plugin:autoclaw` 都没有。
       * 界面因此报「0 个账号 · 已登录 0 个」，把使用者引去重新登录 ——
       * 而真实问题是没有账号当容器，那份 token 一次也用不上。
       *
       * 这里只补**孤儿凭据的容器**，不按 provider 补齐全部（后者会复活
       * 使用者删掉的账号）。代价是每次 `already_loaded` 查一次账号与凭据，
       * 相比"有一份可用 token 却永远用不上"，这个成本可以接受。
       */
      const accountsCreated = await ensurePluginAccounts(db, pluginId, entry.manifest, log);
      /* D-58：顺带补齐旧版登录缺的 authType（只补不改，见函数注释） */
      await backfillAuthType(db, pluginId, log);
      return accountsCreated > 0
        ? { ok: true, status: 'already_loaded', accountsCreated }
        : { ok: true, status: 'already_loaded' };
    }
    /* 闸门②：磁盘清单必须存在且合法（这里已含路径穿越校验） */
    const disk = await readValidatedManifest(root, pluginId);
    if (!disk.ok) {
      return { ok: false, status: 'missing_on_disk', reason: disk.reason };
    }
    const pinned = disk.manifest.runtime?.sha256 ?? '';
    if (!row.fingerprint || !pinned || row.fingerprint !== pinned.slice(0, 16)) {
      log?.warn(
        { pluginId, dbFingerprint: row.fingerprint, diskFingerprint: pinned.slice(0, 16) },
        '[plugins] hot load refused: code fingerprint differs from the authorized one',
      );
      return {
        ok: false,
        status: 'fingerprint_mismatch',
        reason: '磁盘上的代码与授权时钉下的哈希不一致；请重新启用或覆盖安装后再试',
      };
    }

    const result = await loadRuntimePlugin({
      dir: join(root, pluginId),
      manifest: disk.manifest,
      host: host as RuntimeHost,
      /** DB 的 enabled=true 即闸门③的知情同意凭据，不是绕过 */
      acknowledgedCode: true,
    });

    const providers = [...(disk.manifest.runtime?.providers ?? [])];
    if (!result.ok) {
      const reason = `${result.reason}${result.detail ? `: ${result.detail}` : ''}`;
      runtimeRegistry.set({
        id: pluginId,
        manifest: disk.manifest,
        plugin: null,
        error: reason,
        providers,
        loadOutcome: 'failed',
        ...(entry?.uninstalledAt ? { uninstalledAt: entry.uninstalledAt } : {}),
      });
      return { ok: false, status: 'failed', reason };
    }

    runtimeRegistry.set({
      id: pluginId,
      manifest: disk.manifest,
      plugin: result.plugin,
      error: null,
      providers,
      loadOutcome: 'loaded',
      ...(entry?.uninstalledAt ? { uninstalledAt: entry.uninstalledAt } : {}),
    });
    log?.info({ pluginId, providers }, '[plugins] 插件已热加载，无需重启即可登录/投递');

    const accountsCreated = await ensurePluginAccounts(db, pluginId, disk.manifest, log);
    /* D-58：同上，补齐旧版登录缺的 authType */
    await backfillAuthType(db, pluginId, log);
    return { ok: true, status: 'loaded', accountsCreated };
  }

  return {
    async ensureLoaded(pluginId: string): Promise<HotLoadResult> {
      /**
       * 不能在入口直接 `entry?.plugin → already_loaded` 短路：那条捷径会
       * 跳过 `stale_code` 判定，让覆盖安装被报成"已生效"。查一次 DB 的
       * 成本远低于谎报一次运行时状态。
       */
      const pending = inflight.get(pluginId);
      if (pending) return pending;
      const task = doLoad(pluginId).finally(() => inflight.delete(pluginId));
      inflight.set(pluginId, task);
      return task;
    },
  };
}
