/**
 * 插件列表的视图装配（PRD §3.4 的四维状态落地）。
 *
 * ── 为什么这段从 `plugin-routes.ts` 拆出来 ──
 * 它不是"路由"，而是"把两个注册表 + 两张表拼成一份统一的视图"。
 * 混在路由里有两个实际代价：① 那个文件已经贴着 800 行门禁（NFR-12）；
 * ② 这段逻辑无法被单独测 —— 想验"6 个状态都判对"就得起一个 app 打一遍
 * HTTP，而它其实全是纯组合。
 *
 * ── 一份响应里的所有字段必须来自同一时刻 ──
 * 逐条插件查一次库是 N+1，更麻烦的是列表是**一个整体口径**：分几次查
 * 出来的结果可能来自不同时刻（刚启用、刚写凭据），于是同一份 JSON 里
 * 出现 `authorized: true` 但 `state: installed_disabled`。
 * 所以这里先把两张表各查一次，再在内存里逐条组合。
 */
import type { PluginManifest } from '@airouter/contracts';
import type { PluginRegistry, RuntimePluginRegistry } from '@airouter/plugins';
import {
  listAccounts,
  listAllPluginCredentials,
  listPluginRegistry,
  type Database,
} from '@airouter/storage';
import { readExistingManifest, readValidatedManifest, runtimeRootOf, listInstalledIds } from './plugin-disk';

/**
 * 四维组合而成的**唯一**状态口径（PRD §3.1）。
 *
 * ── 为什么由后端算，而不是前端各自推导 ──
 * 前端推导必然与后端漂移：D-32 就是这么踩的 —— 列表说"未启用"、启用接口说
 * "成功"、登录说"未加载"，三处各算一次，使用者只能在页面之间反复刷新。
 * 这里单点计算，前端只做 `state → 文案/色调` 的映射。
 */
export type PluginState =
  | 'installed_disabled'
  | 'awaiting_restart'
  | 'loaded_no_credential'
  | 'ready'
  | 'load_failed'
  | 'stopped_code_resident'
  /**
   * 文件已丢失（磁盘上没目录），且代码也不在内存里。
   *
   * ── 为什么必须单独一个状态 ──
   * 这一格原先落到 `installed_disabled`，而那个标签说「**已安装** · 未启用」、
   * 主操作是「启用」。文件已经被删了，界面却说已安装，还递过来一个能点的按钮 ——
   * 点下去会建出一个 active 账户并写回 `enabled=true`（幽灵授权，见 GAP-01）。
   * 状态标签是主操作的唯一来源，所以修在这里，而不是在各处 `v-if` 里加判断。
   */
  | 'missing_on_disk';

export interface RuntimeStateInput {
  present: boolean;
  authorized: boolean;
  codeLoaded: boolean;
  codeResident: boolean;
  credentialsPresent: boolean;
  loadError: string | null;
  /**
   * 加载结果的结构化表达（`RuntimePluginEntry.loadOutcome`）。
   *
   * **不能**用 `loadError` 是否为 null 来判断"失败" —— 未启用的插件也带
   * error（那是给使用者看的原因）。这两者的下一步动作相反：
   * 加载失败要去修代码/哈希，未启用要去点启用。
   */
  loadOutcome: 'loaded' | 'skipped_not_enabled' | 'failed';
}

/**
 * 判定顺序不是随意的，它是"哪个事实更该先说"的排序。
 *
 * ── `present === false` 排在最前 ──
 * 文件都不在了，"已安装""加载失败"这些说法本身就错。而在文件丢失时给出
 * `load_failed` 会把人引去"修代码/修哈希"（一条永远修不通的路），
 * 给出 `installed_disabled` 会给出一个点了就写出幽灵授权的「启用」按钮。
 * 这一格的正确动作只有一个：清理或重新安装。
 *
 * 但 `present === false` **不是**一律 `missing_on_disk`：卸载后代码仍在内存里
 * 的那一格（REQ-14）必须是「已停止 · 代码驻留」，否则就回到 D-32 的谎报 ——
 * 说"文件没了"而不说"代码还在跑"，撤销执行权限要重启这件事就消失了。
 *
 * ── 其余顺序 ──
 *   1. 加载失败：一条**错误**，比"未启用/待重启"都优先。但它只在
 *      `authorized` 时才算数 —— 见下方注释。
 *   2. 代码驻留：最容易被谎报成"已停止"的状态（撤销执行权限其实要重启）。
 *   3. 授权与加载的两两组合。
 */
export function computePluginState(i: RuntimeStateInput): PluginState {
  /**
   * 文件丢失：先分"代码还在内存里"与"代码也不在了"。
   * 前者是卸载的常态（Node 无法 unloading ESM），必须如实说代码还在跑。
   */
  if (!i.present) {
    return i.codeLoaded ? 'stopped_code_resident' : 'missing_on_disk';
  }

  /**
   * 加载失败只看 `loadOutcome === 'failed'`，**不看 `loadError` 是否为空**。
   *
   * 判错的后果非常具体：在界面上点「启用」之后、重启之前，注册表里的 entry
   * 仍是启动时那份 `skipped_not_enabled` —— 它同样带着 `error` 文案。
   * 用"有 error 就算失败"会把这个**最关键的待重启状态**显示成红色「加载失败」，
   * 而使用者这时该做的恰恰是重启，不是去修代码。
   *
   * ── 为什么还要 `authorized` ──
   * 覆盖安装（REQ-22 的"以覆盖修好坏的插件"）会把 DB 的授权撤成 false，
   * 而内存里那份 entry 的失败原因是**针对旧内容**的。此时继续报
   * 「加载失败」等于让使用者去修一份已经被自己替换掉的代码 ——
   * 真实待办是"重启后启用"。所以失败结论只在"当前仍被授权"时成立。
   */
  if (i.loadOutcome === 'failed' && i.authorized) return 'load_failed';
  if (i.codeResident) return 'stopped_code_resident';
  if (!i.codeLoaded) {
    return i.authorized ? 'awaiting_restart' : 'installed_disabled';
  }
  /**
   * 代码在进程里、授权却已撤销 —— 也是"已停止 · 代码驻留"。
   * 这一支覆盖"界面点停用"：DB 已 false，但代码还在跑，撤销执行权限要重启。
   */
  if (!i.authorized) return 'stopped_code_resident';
  return i.credentialsPresent ? 'ready' : 'loaded_no_credential';
}

export interface PluginListView {
  data: Array<Record<string, unknown>>;
  meta: {
    /** 授权了但代码未加载的插件数 —— 顶部横幅的口径（REQ-12） */
    restartPending: number;
    /**
     * 加载失败的插件数。
     *
     * ── 为什么单独一个数，而不是并进 `restartPending` ──
     * 两者的下一步动作相反：待重启的是"重启就好"，加载失败的是"重启也修不好"。
     * 并进同一个横幅，那句话就会暗示"重启能修好"—— 而重启修不好坏掉的代码。
     * 但完全不汇总也不行：实测构造出过 `restartPending=0` 而有一张红色卡片的情形，
     * 此时页面上**没有任何汇总提示**，得靠人逐张卡片扫。
     */
    loadFailed: number;
  };
}

/**
 * 装配列表。
 *
 * 声明式与运行时**必须合并返回**：只回 `registry.summaries()` 的后果是运行时
 * 插件（代码已加载、登录端点也能用）在列表里根本看不到 —— 使用者在页面上
 * 无从启用、无从登录，只能靠 curl 摸到那些端点（D-32 原样）。
 *
 * ── `pluginDir` 为什么必须传 ──
 * `manifestModified`（REQ-21）要回答的是"数据库里钉的那份代码，磁盘上还是它吗"，
 * 而唯一的真相来源是**磁盘上的 manifest.json**。用内存 entry 的清单代替它，
 * 会在覆盖安装后必然误报（内存是旧快照，DB 已更新）—— 那就是 GAP-04。
 */
export async function buildPluginListView(
  db: Database,
  registry: PluginRegistry,
  runtimeRegistry: RuntimePluginRegistry | null,
  pluginDir: string,
): Promise<PluginListView> {
  const declarative = registry.summaries();

  const registryRows = await listPluginRegistry(db);
  const authorizedById = new Map(registryRows.map((r) => [r.pluginId, r]));
  const allCredentials = await listAllPluginCredentials(db);
  const credProviders = new Map<string, string[]>();
  for (const c of allCredentials) {
    const list = credProviders.get(c.pluginId) ?? [];
    list.push(c.provider);
    credProviders.set(c.pluginId, list);
  }

  /**
   * ── 账号计数（D-41）──
   *
   * **账号是容器，登录是账号上的动作。** 卡片上不能再给一个不指定账号的「登录」：
   * 多账号下它说不清登录的是谁，实际隐式落到 `default` 槽位 ——
   * 界面上于是出现「两个平级入口，其中一个偷偷改 default」这种结构。
   *
   * 要能消除它，界面必须先知道"这个插件有几个账号、有几个已登录"，
   * 否则只能给一个笼统的「账号」按钮 + 一个笼统的「登录」按钮。
   * 两个数都由服务端算：前端各算一次必然与 `state` 漂移（D-32 的教训）。
   *
   * `loggedIn` 的判据与登录面板一致：该账号**槽位**上有未过期的凭据。
   * 与 `credentialsPresent` 的区别是粒度 —— 后者只回答"这个插件有没有凭据"，
   * 它无法区分"两个账号里只有一个登录了"。
   */
  const accounts = await listAccounts(db);
  const accountsByPlugin = new Map<string, Array<{ slot: string | null; provider: string | null }>>();
  for (const a of accounts) {
    if (!a.providerType.startsWith('plugin:')) continue;
    const pluginId = a.providerType.slice('plugin:'.length);
    const list = accountsByPlugin.get(pluginId) ?? [];
    list.push({ slot: a.pluginSlot ?? null, provider: a.pluginProvider ?? null });
    accountsByPlugin.set(pluginId, list);
  }
  /** (pluginId, provider, slot) → 是否有可用凭据 */
  const credKey = (pluginId: string, provider: string, slot: string): string =>
    `${pluginId}\u0000${provider}\u0000${slot}`;
  const credSlots = new Set<string>();
  for (const c of allCredentials) {
    credSlots.add(credKey(c.pluginId, c.provider, c.slot ?? 'default'));
  }

  function accountStatsOf(pluginId: string): { accountCount: number; loggedInCount: number } {
    const list = accountsByPlugin.get(pluginId) ?? [];
    let loggedInCount = 0;
    for (const a of list) {
      if (!a.provider) continue;
      if (credSlots.has(credKey(pluginId, a.provider, a.slot ?? 'default'))) loggedInCount += 1;
    }
    return { accountCount: list.length, loggedInCount };
  }

  /**
   * 每个插件的磁盘清单（一次性读，供 `present` 与 `manifestModified` 共用）。
   *
   * 读盘有一点点 IO 代价，但换来两个关键性质的正确性：
   * ① 用户手工 `rm -rf` 掉的插件能被如实标成"文件已丢失"，而不是继续显示
   *    「已安装 · 未启用」并递一个会写出幽灵授权的「启用」按钮（GAP-02）；
   * ② `manifestModified` 与"文件是否被外部改动"变成同一件事（GAP-04）。
   * 插件数量是个位数，这点 IO 远小于一次误报的代价。
   */
  const diskShaById = new Map<string, string | null>();
  const diskPresentById = new Map<string, boolean>();
  for (const rt of runtimeRegistry?.all() ?? []) {
    const existing = await readExistingManifest(runtimeRootOf(pluginDir), rt.id);
    const corrupted = existing !== null && 'corrupted' in existing;
    diskPresentById.set(rt.id, existing !== null);
    diskShaById.set(
      rt.id,
      existing && !corrupted && existing.sha256 ? existing.sha256.slice(0, 16) : null,
    );
  }

  /**
   * ── 磁盘上有、但注册表里还没有的插件（GAP-03）──
   *
   * 注册表只在**启动时**从磁盘扫一遍。界面刚装的插件于是完全不在列表里：
   * 使用者点完「确认安装 → 回到列表」，看到的还是原来那些。
   * REQ-09 的验收标准要的是「该插件显示『已安装 · 未启用』」。
   *
   * 所以列表必须补上这些"磁盘有、注册表无"的条目。它们的代码一定没加载
   * （没经过启动 import），故四个维度是确定的：present=true、authorized
   * 取库行、codeLoaded=false、codeResident=false。
   *
   * `enable` 侧也要配合（`plugin-routes.ts` 会从磁盘补一个 entry 再处理），
   * 否则 commit 响应里那句 `nextAction: 'enable'` 指向的动作仍然 404 ——
   * 一个"照着指引做却失败"的入口比没有指引更糟。
   *
   * ── 已知缝隙：清单**损坏**时这一格仍然不可见（下一版处理）──
   * 下面用 `readValidatedManifest` 取清单，损坏 / schema 不合法 / 缺 `runtime`
   * 块时**跳过**这个条目。于是"库里有授权、磁盘有目录、但清单是坏的"这种
   * 状态在列表里查不到：`restartPending=0`、`loadFailed=0`，顶部一片安静，
   * 而库里 `enabled=true` 明明白白。
   *
   * 跳过的理由是**不能用一份不合法清单去渲染卡片**（它的 `permissions`
   * 正是四道闸门④的输入，而且字段可能缺）。但代价是"发现问题"这一步断了：
   *   enable → 400 `install_manifest_corrupted`（拒绝得对，但没人知道要试）
   *   DELETE → 200 且库行被清（有救，同样要人先想到）
   * 修复路径（同 id 覆盖安装）不依赖列表，所以**不阻断交付**；
   * 缺的只是"有人告诉你这里坏了"。下一版会给它一个独立可见状态，
   * 届时**不要**以为"列表已经完整覆盖磁盘状态"——它没有。
   */
  const known = new Set((runtimeRegistry?.all() ?? []).map((rt) => rt.id));
  const onDiskOnly: Array<{
    id: string; manifest: PluginManifest; sha16: string | null;
  }> = [];
  for (const id of await listInstalledIds(runtimeRootOf(pluginDir))) {
    if (known.has(id)) continue;
    const read = await readValidatedManifest(runtimeRootOf(pluginDir), id);
    if (!read.ok) continue;
    onDiskOnly.push({
      id,
      manifest: read.manifest,
      sha16: (read.manifest.runtime?.sha256 ?? '').slice(0, 16) || null,
    });
  }

  const runtimeSummaries = (runtimeRegistry?.all() ?? []).map((rt) => {
    const row = authorizedById.get(rt.id) ?? null;
    /**
     * `present` = 磁盘上有目录 **且** 没被卸载过。
     *
     * 两个条件都要：只有 `uninstalledAt` 会漏掉"用户手工删了目录"；
     * 只看磁盘会让卸载后的 entry 被报成 present=true（列表里明明还在，
     * 但它的文件已经不在了 —— 而 REQ-14 要的正是这个诚实状态）。
     */
    const present = !rt.uninstalledAt && (diskPresentById.get(rt.id) ?? false);
    const authorized = row?.enabled === true;
    const codeLoaded = rt.plugin !== null;
    const codeResident = codeLoaded && (!present || !authorized);
    /**
     * 有凭据 = 该插件任一 provider 有凭据行。
     *
     * 不看 `expired`：过期了但没删的行仍然"有凭据"—— 它代表使用者**登录过**，
     * 而"是否还能用"由登录面板显示 `expired`。在这里判过期会让列表
     * 在 token 自然过期的那一刻从「可用」跳成「未登录」，而使用者什么都没做。
     */
    const credentialsPresent = (credProviders.get(rt.id) ?? []).length > 0;
    /**
     * REQ-21：DB 指纹（授权时钉的入口哈希前 16 位）与**磁盘当前清单**比对。
     *
     * ── 为什么基准必须是磁盘而不是内存快照（GAP-04 的根因）──
     * `rt.manifest` 是启动时读进内存的那份。覆盖安装会把 DB 指纹更新成新内容的
     * 哈希，而内存快照仍是旧的 —— 于是"DB 新 vs 内存旧"必然不等，被误报成
     * "清单被外部修改过"。可磁盘其实是界面自己刚写过的，没有任何外部改动。
     *
     * 而"内存旧 vs 磁盘新"确实存在，但它不是"被外部修改"，是"**待重启**"——
     * 那件事由 `state`（`awaiting_restart`）说，不该在这里再报一次错。
     *
     * 两个值都没有时（无库行 / 磁盘无清单）不下结论：无行说明从没授权过，
     * 无清单已被 `present` / `state` 表达，这里叠加第二个结论只会重复报警。
     */
    const pinned = row?.fingerprint ?? null;
    const onDisk = diskShaById.get(rt.id) ?? null;
    const manifestModified = Boolean(pinned && onDisk && !onDisk.startsWith(pinned));

    const state = computePluginState({
      present, authorized, codeLoaded, codeResident, credentialsPresent,
      loadError: rt.error,
      loadOutcome: rt.loadOutcome,
    });
    const accountStats = accountStatsOf(rt.id);

    return {
      id: rt.id,
      version: rt.manifest.version,
      /** 语义不变：**代码是否在进程里**（既有前端与回归都依赖这一点） */
      enabled: codeLoaded,
      /** 新增：DB 授权。不复用 `enabled` 是因为后者语义已被四道闸门占满 */
      authorized,
      present,
      codeLoaded,
      codeResident,
      credentialsPresent,
      manifestModified,
      state,
      protocols: [...rt.manifest.protocols],
      permissions: {
        readablePaths: [...rt.manifest.permissions.readablePaths],
        allowedOutboundHosts: [...rt.manifest.permissions.allowedOutboundHosts],
        mayDecryptSecrets: rt.manifest.permissions.mayDecryptSecrets,
        mayReadSystemCredentials: rt.manifest.permissions.mayReadSystemCredentials,
      },
      fingerprint: null,
      autoDiscovery: false as const,
      executionModel: 'runtime' as const,
      providers: [...rt.providers],
      loginHints: [...(rt.manifest.runtime?.loginHints ?? [])],
      pinnedSha256: rt.manifest.runtime?.sha256 ?? null,
      /** D-41：账号是容器，登录挂账号上；这两个数决定卡片给什么入口 */
      ...accountStats,
      /** 安装时落进清单的原始文件名（只作追溯，绝不参与路径） */
      originalFilename: readOriginalFilename(rt.manifest),
      /**
       * 加载失败原因。前端要能区分"没启用"和"启用了但加载炸了" ——
       * 两者的下一步动作完全不同（前者去启用，后者去修哈希/代码）。
       */
      loadError: rt.error,
    };
  });

  /**
   * 磁盘有、注册表无的条目（刚装完还没重启）。
   *
   * 这些卡片的字段全部来自**磁盘清单 + 库行**，没有一处来自内存 entry ——
   * 因为内存里根本没有它。`codeLoaded` 一定是 false：代码只可能在启动时
   * `import()`，而它是在启动之后才落盘的。
   *
   * `state` 因此只可能是两种：
   *   · 库里有 `enabled=true` 的行 → `awaiting_restart`（授权了但代码没加载）
   *   · 没有行 / 行是 false        → `installed_disabled`（就是 REQ-09 要的那格）
   * 两种情况都不可能是 load_failed —— 没尝试过加载，谈不上失败。
   */
  const diskOnlySummaries = onDiskOnly.map((d) => {
    const row = authorizedById.get(d.id) ?? null;
    const authorized = row?.enabled === true;
    const credentialsPresent = (credProviders.get(d.id) ?? []).length > 0;
    const state: PluginState = authorized ? 'awaiting_restart' : 'installed_disabled';
    const accountStats = accountStatsOf(d.id);
    return {
      id: d.id,
      version: d.manifest.version,
      enabled: false,
      authorized,
      present: true,
      codeLoaded: false,
      codeResident: false,
      credentialsPresent,
      /* DB 指纹与磁盘清单比：覆盖安装后两者一致，故这里通常为 false */
      manifestModified: Boolean(
        row?.fingerprint && d.sha16 && !d.sha16.startsWith(row.fingerprint),
      ),
      state,
      protocols: [...d.manifest.protocols],
      permissions: {
        readablePaths: [...d.manifest.permissions.readablePaths],
        allowedOutboundHosts: [...d.manifest.permissions.allowedOutboundHosts],
        mayDecryptSecrets: d.manifest.permissions.mayDecryptSecrets,
        mayReadSystemCredentials: d.manifest.permissions.mayReadSystemCredentials,
      },
      fingerprint: null,
      autoDiscovery: false as const,
      executionModel: 'runtime' as const,
      providers: [...(d.manifest.runtime?.providers ?? [])],
      loginHints: [...(d.manifest.runtime?.loginHints ?? [])],
      pinnedSha256: d.manifest.runtime?.sha256 ?? null,
      ...accountStats,
      originalFilename: readOriginalFilename(d.manifest),
      /* 没加载过 → 没有失败原因。给 null 而不是编一句"未加载"，
         否则前端会把"刚装完"显示成带原因的错误 */
      loadError: null,
    };
  });

  /**
   * 声明式插件保持原样，但**也要有 `state`** —— 否则前端的映射表
   * 得为两类插件各写一条分支，而分支一旦分叉就会出现"声明式卡片
   * 永远没有状态标签"这种半成品的界面。
   *
   * 声明式的 `enabled` 是"清单里勾了勾"且读凭据即生效，没有"待重启"这一维，
   * 所以只有 ready / installed_disabled 两态。
   */
  const declarativeWithState = declarative.map((d) => ({
    ...d,
    authorized: d.enabled,
    present: true,
    codeLoaded: d.enabled,
    codeResident: false,
    credentialsPresent: false,
    manifestModified: false,
    state: (d.enabled ? 'ready' : 'installed_disabled') as PluginState,
    originalFilename: null,
  }));

  return {
    data: [...declarativeWithState, ...runtimeSummaries, ...diskOnlySummaries],
    meta: {
      /**
       * 由后端算而不是让前端过滤 `state`：前端过滤会把"加载失败"也算进
       * 待重启（它同样满足 `authorized && !codeLoaded`），横幅于是给出一句
       * "重启就能好"的错误建议 —— 而重启修不好坏掉的代码。
       */
      restartPending: [...runtimeSummaries, ...diskOnlySummaries]
        .filter((p) => p.state === 'awaiting_restart').length,
      /**
       * 加载失败单独计数、单独展示。
       *
       * 不给这个数会怎样：实测构造出过 `restartPending=0` 而某张卡片是红色
       * `load_failed` 的情形 —— 此时页面上**没有任何汇总提示**，
       * 只有把每张卡片都扫一遍才能发现。而"页面顶部有一个汇总"正是
       * 使用者判断"要不要往下看"的依据。
       */
      loadFailed: [...runtimeSummaries, ...diskOnlySummaries]
        .filter((p) => p.state === 'load_failed').length,
    },
  };
}

/** 清单里的 `originalFilename` 不是 schema 字段（会被 zod 剥掉），故按 unknown 读 */
function readOriginalFilename(manifest: PluginManifest): string | null {
  const v = (manifest as { originalFilename?: unknown }).originalFilename;
  return typeof v === 'string' && v !== '' ? v : null;
}
