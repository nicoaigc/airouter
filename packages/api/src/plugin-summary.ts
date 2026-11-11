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
  listAllPluginCredentials,
  listPluginRegistry,
  type Database,
} from '@airouter/storage';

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
  | 'stopped_code_resident';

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
 * 判定顺序不是随意的，它是"哪个事实更该先说"的排序：
 *   1. 加载失败 —— 这是一条**错误**，比任何"未启用/待重启"都优先。
 *      把加载失败的插件显示成"已安装 · 未启用"会让人去点启用（点不动），
 *      而真因是代码坏了或哈希不符。
 *   2. 代码驻留 —— 文件没了/授权撤了但代码还在进程里，这是最容易被
 *      谎报成"已停止"的状态（撤销执行权限其实要重启）。
 *   3. 授权与加载的两两组合。
 */
export function computePluginState(i: RuntimeStateInput): PluginState {
  /**
   * 加载失败只看 `loadOutcome === 'failed'`，**不看 `loadError` 是否为空**。
   *
   * 判错的后果非常具体：在界面上点「启用」之后、重启之前，注册表里的 entry
   * 仍是启动时那份 `skipped_not_enabled` —— 它同样带着 `error` 文案。
   * 用"有 error 就算失败"会把这个**最关键的待重启状态**显示成红色「加载失败」，
   * 而使用者这时该做的恰恰是重启，不是去修代码。
   */
  if (i.loadOutcome === 'failed') return 'load_failed';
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
  };
}

/**
 * 装配列表。
 *
 * 声明式与运行时**必须合并返回**：只回 `registry.summaries()` 的后果是运行时
 * 插件（代码已加载、登录端点也能用）在列表里根本看不到 —— 使用者在页面上
 * 无从启用、无从登录，只能靠 curl 摸到那些端点（D-32 原样）。
 */
export async function buildPluginListView(
  db: Database,
  registry: PluginRegistry,
  runtimeRegistry: RuntimePluginRegistry | null,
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

  const runtimeSummaries = (runtimeRegistry?.all() ?? []).map((rt) => {
    const row = authorizedById.get(rt.id) ?? null;
    /**
     * `present` 取自 entry 的 `uninstalledAt`（卸载后 entry 刻意保留，
     * 见 runtime-registry.ts 的 E1 注释）。直接看磁盘目录能得到同样的值，
     * 但那是第二次 IO 且可能与注册表不一致 —— 单点来源更可信。
     */
    const present = !rt.uninstalledAt;
    const authorized = row?.enabled === true;
    const codeLoaded = rt.plugin !== null;
    const codeResident = Boolean(rt.uninstalledAt) && codeLoaded;
    /**
     * 有凭据 = 该插件任一 provider 有凭据行。
     *
     * 不看 `expired`：过期了但没删的行仍然"有凭据"—— 它代表使用者**登录过**，
     * 而"是否还能用"由登录面板显示 `expired`。在这里判过期会让列表
     * 在 token 自然过期的那一刻从「可用」跳成「未登录」，而使用者什么都没做。
     */
    const credentialsPresent = (credProviders.get(rt.id) ?? []).length > 0;
    /**
     * REQ-21：DB 指纹（入口 sha256 前 16 位）与磁盘清单比对。
     * 只有"库里有行且有指纹"时才谈得上"被外部修改"——
     * 无行说明从没授权过，那时候清单是刚装上的，比无可比。
     */
    const pinned = row?.fingerprint ?? null;
    const onDisk = (rt.manifest.runtime?.sha256 ?? '').slice(0, 16);
    const manifestModified = Boolean(pinned && onDisk && !onDisk.startsWith(pinned));

    const state = computePluginState({
      present, authorized, codeLoaded, codeResident, credentialsPresent,
      loadError: rt.error,
      loadOutcome: rt.loadOutcome,
    });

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
    data: [...declarativeWithState, ...runtimeSummaries],
    meta: {
      /**
       * 由后端算而不是让前端过滤 `state`：前端过滤会把"加载失败"也算进
       * 待重启（它同样满足 `authorized && !codeLoaded`），横幅于是给出一句
       * "重启就能好"的错误建议 —— 而重启修不好坏掉的代码。
       */
      restartPending: runtimeSummaries.filter((p) => p.state === 'awaiting_restart').length,
    },
  };
}

/** 清单里的 `originalFilename` 不是 schema 字段（会被 zod 剥掉），故按 unknown 读 */
function readOriginalFilename(manifest: PluginManifest): string | null {
  const v = (manifest as { originalFilename?: unknown }).originalFilename;
  return typeof v === 'string' && v !== '' ? v : null;
}
