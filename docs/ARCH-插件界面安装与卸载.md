# ARCH · 插件界面安装与卸载（增量）

| 项 | 内容 |
|---|---|
| 上游需求 | `docs/PRD-插件界面安装与卸载.md`（REQ-01 ~ REQ-22） |
| 既有裁决 | D-28（bodyLimit 64 MiB）、D-30（四道闸门）、D-31（登录/凭据）、D-32（可见性）、D-33（静态推断 / enabled≠acknowledged） |
| 本文性质 | 设计 + 任务分解，**不含实现代码** |
| 结论摘要 | ① **不加列、不新增迁移**（`plugin_registry` 现有六列够用）② 授权源求解收敛成**一个函数**，DB 覆盖 env ③ 静态推断从 `scripts/` **下沉到 `@airouter/plugins`**，脚本改为导入 ④ 新增 3 个后端文件 + 2 个前端文件，`plugin-routes.ts` 不超 800 行 ⑤ **不新增 npm 依赖** |

---

## 1. 实现方案总述

**分层与数据流。** 沿用既有四层：`storage`（纯数据 + 一条授权求解策略）→ `plugins`（插件领域：静态扫描、清单构建、运行时注册表）→ `api`（路由，只做编排与文案）→ `web`（展示）。不引入新抽象层，不建"安装服务"类；安装/卸载是一组路由 + 两组 repo 函数，与现有 553 行的 `plugin-routes.ts` 同构，只是搬到独立文件。

**安装 = 两阶段无状态 + 内存函数式落盘。** `preview` 只接 base64 文本、只做静态扫描，**不碰磁盘**（REQ-01 断言目录 mtime 不变）；`commit` 收同一份 base64，**重算 sha256 并与请求声明值比对**、**重新做 provider 推断**（不信任 preview 回传的 `providers`，见 §3.5-E3），然后写 `plugins/runtime/<id>/index.mjs` + `manifest.json`，最后 upsert `plugin_registry` 行。库写失败必须回滚已落盘目录（REQ-22），因此落盘顺序是「先写临时目录 → rename → 写库 → 失败则删目录」。前端持有 base64 二次提交（Q-6 已拍板），服务端**不建临时上传目录**。

**授权源唯一语义。** 新增 `resolveEnabledPluginIds(db, envIds)`，放在 `packages/storage/src/plugin-registry-repo.ts`（不能放 `plugins`：`check:packages` 禁止 `plugins → storage` 反向依赖）。语义为**DB 覆盖 env，绝不并集**：有行以行为准（env 冲突只 warn），无行且 env 列了则采纳并**回填**。接入点在 `app.ts` 的 `loadRuntimePluginsFromDir` 之前（此时 `options.database` 已确定），回填在加载之后（那时才拿到清单真实 version/permissions，见 §3.2）。

**四维状态由后端单点计算，卸载驻留显式建模。** PRD §3.1 的六个标签不许前端各自推导 —— 前端推导必然与后端漂移（D-32 的教训）：`GET /plugins` 为每个运行时插件返回 `state`，前端只做 `state → 文案/色调` 映射。Node 无法 unloading ESM，故卸载**不删注册表 entry**、不摘 `plugin` 实例，而是打 `uninstalledAt` 标记：列表仍在（REQ-14 要求"不消失"）、`present` 判 false、`state` 变 `stopped_code_resident`。这样"文件没了 / 代码还在"是一等状态，而非靠注释说明。

**800 行门禁。** `plugin-routes.ts` 只做小幅增量（列表四维字段 + 启用写库，553 → 约 620），新逻辑全部进 `plugin-install-routes.ts`（约 330）与 `plugin-disk.ts`（约 140）。前端把状态映射抽成纯函数文件，让 `PluginsView.vue` 保持在 560 以内。

---

## 2. 文件列表

| 类型 | 相对路径 | 职责 | 预估行数 |
|---|---|---|---|
| 新建 | `packages/plugins/src/plugin-source-scan.ts` | **纯静态扫描**：`scanPluginSource(text)` / `providerIdFromExportName` / `buildRuntimeManifest` / `assertPluginId`。**只吃 string，不吃模块引用** | ~200 |
| 修改 | `packages/plugins/src/index.ts` | 导出上述模块（+1 行） | 29 |
| 修改 | `packages/plugins/src/runtime-registry.ts` | `RuntimePluginEntry` 加 `uninstalledAt`；新增 `markUninstalled(id)` / `presentIds()` | 216 → ~240 |
| 修改 | `packages/plugins/src/login-session.ts` | 新增 `discardByPlugin(pluginId): number`（卸载时清掉挂起会话） | 458 → ~472 |
| 新建 | `packages/storage/src/plugin-registry-repo.ts` | `resolveEnabledPluginIds` / `upsertPluginRegistry` / `deletePluginRegistry` / `listPluginRegistry` / `backfillPluginRegistry` | ~160 |
| 修改 | `packages/storage/src/index.ts` | 导出新 repo（+1 行） | 15 |
| 新建 | `packages/api/src/plugin-disk.ts` | 落盘/删除/清单读写 + **id 路径双校验**（resolve 后比对，D-30 闸门①同款） | ~140 |
| 新建 | `packages/api/src/plugin-install-routes.ts` | `POST /plugins/install/preview`、`POST /plugins/install`、`DELETE /plugins/:id` | ~330 |
| 修改 | `packages/api/src/plugin-routes.ts` | 列表补 `state/present/authorized/codeResident`；`enable` 写库；`disable` 写库；挂载安装路由 | 553 → ~620 |
| 修改 | `packages/api/src/app.ts` | 新增 `runtimePluginEnvIds`，接入 `resolveEnabledPluginIds` + 回填 + 清单指纹校验 | 646 → ~690 |
| 修改 | `packages/app/src/server.ts`、`scripts/dev-fullstack.ts` | 改传 `runtimePluginEnvIds`（`enabledRuntimePlugins` 降级为仅测试覆写） | 各 +2 |
| 修改 | `scripts/plugin-install.ts` | 删掉本文件的 `analyze/buildManifest/providerIdFromExportName`，改为从 `@airouter/plugins` 导入；`entry` 改固定 `index.mjs`（Q-1） | 475 → ~330 |
| 新建 | `apps/web/src/components/PluginInstallDrawer.vue` | 两步抽屉：选文件 → 预检结果（域名/provider/哈希/覆盖对比/勾选/手工 provider） | ~380 |
| 新建 | `apps/web/src/components/PluginUninstallDialog.vue` | 四条后果 + `codeResident` 时额外勾选 + danger 按钮 | ~130 |
| 新建 | `apps/web/src/plugin-status.ts` | `state → { label, tone, primaryAction }` 纯映射表（唯一显示口径） | ~90 |
| 修改 | `apps/web/src/views/PluginsView.vue` | 顶部待重启横幅、状态标签改用 `plugin-status`、接入安装/卸载入口 | 498 → ~560 |
| 修改 | `apps/web/src/api/client.ts` | 3 个新方法 + `PluginState` / `PluginSummary` 扩展 | 637 → ~720 |
| 修改 | `plugins/README.md` | 落盘名固定 `index.mjs`、界面安装取代 CLI 为主路径、`RUNTIME_PLUGINS` 降级为兼容层 | 文档 |
| 新建 | `packages/plugins/test/plugin-source-scan.test.ts`、`packages/storage/test/plugin-registry-repo.test.ts`、`packages/api/test/plugin-install.test.ts`、`packages/api/test/plugin-uninstall.test.ts` | 扫描纯函数（含"进程内无模块缓存命中"断言，REQ-02）/ 求解矩阵 4 情形 + 回填 / preview·commit·超限·id·覆盖撤销·内容变更 / 卸载四后果 + 代码驻留 + 绑定不变 | ~710 |

---

## 3. 数据结构与接口

### 3.1 `@airouter/plugins` · 静态扫描（B 点的落点）

```ts
/** 纯数据事实。**不含任何可执行引用**（无函数、无 module、无 class） */
export interface PluginSourceFacts {
  bytes: number;
  sha256: string;                 // 十六进制全长
  providers: string[];            // 导出名反推；为空时退到 providerId 字面量
  hosts: string[];                // 出站域名（已排除回环 + CDN）
  cdnHosts: string[];             // 被排除的 CDN 域名，供展示
  exportedNames: string[];
  declaredProviderIds: string[];
  warnings: string[];
}

/** 唯一入口：入参是**源码文本**。类型层面就不可能 import 插件。 */
export function scanPluginSource(source: string): PluginSourceFacts;

/** 命名导出 → provider id（加载器 `pickPluginExports` 的逆运算） */
export function providerIdFromExportName(name: string): string | null;

/** 供 CLI 使用的 fs 包装（内部 readFile 后调 scanPluginSource；不 import 代码） */
export function scanPluginFile(path: string): Promise<PluginSourceFacts>;

/** 构建清单。entry 恒为 'index.mjs'（Q-1） */
export function buildRuntimeManifest(input: {
  id: string; version: string; facts: PluginSourceFacts;
  description?: string; bytes: number;
}): PluginManifest;

export const PLUGIN_ID_RE: RegExp;                 // /^[a-z0-9][a-z0-9._-]*$/
export const RESERVED_PLUGIN_IDS: ReadonlySet<string>;  // 'runtime', 'readme'
export function assertPluginId(id: string): { ok: true } | { ok: false; reason: 'bad_id' | 'reserved_id' };
```

> **不 import 代码**的保障不是靠注释：`scanPluginSource` 的参数与返回值都是纯值类型，模块内不存在 `import()`/`require()`/`eval`；`scanPluginFile` 只 `readFile`。REQ-02 的断言落在测试里（扫描后 `process.moduleLoadList`/`import.meta` 缓存无该路径）。

### 3.2 `@airouter/storage` · 授权求解（A 点）

```ts
export interface PluginRegistryRow {
  pluginId: string; version: string;
  permissions: Record<string, unknown>;  // 清单 permissions 原样
  enabled: boolean; fingerprint: string | null; enabledAt: Date | null;
}

export interface EnabledResolution {
  /** 最终加载集合（**DB 覆盖 env**，非并集） */
  enabled: Set<string>;
  /** env 列了、DB 无行 —— 采纳，待加载成功后回填 */
  backfill: string[];
  /** env 列了但 DB 明确 enabled=false —— 不加载，启动 warn */
  shadowed: string[];
}

/** 唯一语义来源。除它以外任何地方都不得自行合并 DB 与 env。 */
export function resolveEnabledPluginIds(
  db: Database, envIds: string[],
): Promise<EnabledResolution>;

/** 加载成功后回填（拿磁盘清单的真实 version/permissions，不猜） */
export function backfillPluginRegistry(
  db: Database, rows: Array<{ id: string; version: string; permissions: Record<string, unknown>; fingerprint: string }>,
): Promise<number>;

export function upsertPluginRegistry(db: Database, row: PluginRegistryRow): Promise<void>;
export function deletePluginRegistry(db: Database, pluginId: string): Promise<number>;
export function listPluginRegistry(db: Database): Promise<PluginRegistryRow[]>;
```

**接线细节（A 点必须明确的部分）**

1. `BuildAppOptions.enabledRuntimePlugins?: Set<string>` **语义改为"显式覆写，跳过求解"**（只给测试用；现有 5 处测试传 `new Set()` 因此**全部保持绿**）。
2. 新增 `BuildAppOptions.runtimePluginEnvIds?: string[]`，服务入口（`server.ts` / `dev-fullstack.ts`）改传它。
3. 在 `app.ts` 内、`loadRuntimePluginsFromDir` 调用之前：
   `const enabled = options.enabledRuntimePlugins ?? (options.database ? (await resolveEnabledPluginIds(options.database, options.runtimePluginEnvIds ?? [])).enabled : new Set(options.runtimePluginEnvIds ?? []))`；`shadowed` 逐条 `app.log.warn`。
4. 加载之后：把 `backfill` 中**确实加载出 entry** 的 id 组装成行调 `backfillPluginRegistry`；env 列了但磁盘没目录的，warn 一句并**不写库**。
5. REQ-21 指纹校验在同一处：`row.fingerprint` 与 entry 的 `manifest.runtime.sha256.slice(0,16)` 不一致 → warn 并在 `GET /plugins` 的 `manifestModified: true` 上体现。

### 3.3 端点契约（在 PRD 草案上补齐判定字段）

```
POST /api/v1/admin/plugins/install/preview
  body { filename, contentBase64 }
  200  { id, bytes, sha256, providers, hosts, cdnHosts, exportedNames, warnings[],
         exists, existingSha256?, existingHosts?, existingProviders?,
         hostsAdded[], hostsRemoved[],                       // REQ-18
         canCommit, blockReason? }                            // REQ-05：无 provider 时 canCommit=false
  400  install_not_mjs | install_empty | install_too_large | install_bad_id | install_reserved_id

POST /api/v1/admin/plugins/install
  body { filename, contentBase64, id, sha256, providers?, version?, overwrite? }
  200  { id, sha256, bytes, requiresRestart: true, nextAction: 'enable',
         revoked?, codeStillLoaded?, providers, hosts, providersSource }
  400  install_content_changed | install_no_provider | install_exists_requires_overwrite | install_bad_id
  500  install_write_failed | install_registry_write_failed（已回滚落盘）

DELETE /api/v1/admin/plugins/:id
  200  { id, removed: true, accountDisabled, credentialsCleared, bindingsKept,
         codeStillLoaded, requiresRestart, sessionsDiscarded }
  404  not_found
  500  uninstall_dir_failed

GET  /api/v1/admin/plugins            （既有，扩展）
  200  { data: PluginSummary[], meta: { restartPending: number } }
POST /api/v1/admin/plugins/:id/enable （既有，语义扩展）
  body { acknowledgedPaths?, acknowledgedCode? }
  200  { enabled, acknowledged, requiresRestart?, requiredEnv?, nextAction, providers, ... }
```

### 3.4 状态枚举与新增字段（四维状态的**唯一**来源）

```ts
export type PluginState =
  | 'installed_disabled'       // present + 未授权 + 未加载   → 已安装 · 未启用（灰）
  | 'awaiting_restart'         // present + 已授权 + 未加载   → 已启用 · 待重启（警告黄）
  | 'loaded_no_credential'     // present + 已授权 + 已加载 + 无凭据 → 运行中 · 未登录（绿）
  | 'ready'                    // present + 已授权 + 已加载 + 有凭据 → 可用（绿）
  | 'load_failed'              // loadError 非空 → 加载失败（红）
  | 'stopped_code_resident';   // 未授权 + 已加载 / 已卸载但驻留 → 已停止 · 代码驻留（警告黄）

// PluginSummary 增量（仅 runtime 条目；declarative 保持原样 + state='ready'|'installed_disabled'）
{ state: PluginState;
  present: boolean;          // 磁盘目录是否存在
  authorized: boolean;       // plugin_registry.enabled
  codeLoaded: boolean;       // registry entry.plugin !== null（既有 enabled 字段语义不变）
  codeResident: boolean;     // 看过 uninstalledAt !== null
  credentialsPresent: boolean;
  manifestModified: boolean; // REQ-21
  originalFilename: string | null;
}
```

**`enable` 的写库时机（REQ-11）**：通过 `acknowledgedCode` 校验 → 建/复用账户 → `upsertPluginRegistry({enabled: true, enabledAt: now, fingerprint: pin})`；写库失败回滚 `registry.disable` 与账户状态。`disable` 对称写 `enabled: false, enabledAt: null`。

### 3.5 四个关键风险的裁决（E 点）

**E1 · 卸载运行中的插件 → entry 保留，不摘实例。** 移除 entry 会让 `findByProvider` 立刻返回 null，于是正在进行中的投递（已拿到 fetch、正在等上游）不受影响，但**下一次选路**会走到 `plugin_not_loaded`。这本身是我们要的（账户已 disabled，本来就该跳过）。真正的分歧是"列表要不要还看得见它"：REQ-14 明确要求不消失，所以 **entry 保留 + `uninstalledAt` 标记**，`findByProvider` 保持可用（只是不再有 candidate 会带着 `pluginProvider` 进来，因为账户已停用）。在途请求：`chat-routes` 侧持有的是已解析好的 `fetch`，删目录不影响已 `import()` 的模块，故**在途请求正常完成**；这是可接受且必须如实告知的唯一行为。

**E2 · 覆盖安装运行中的插件 → 旧代码继续被选中，直到重启。** `plugin_registry.enabled` 强制 false 只影响**下次启动**的加载决策，不会让内存里的实例失效。因此覆盖后**必须同时把账户置 `disabled`**（裁决见 §8-3），否则旧代码会继续拿旧 token 投递新请求，而界面说"授权已撤销"。三条事实并列呈现：`revoked: true`（授权已撤）、`codeStillLoaded: true`（旧代码在内存）、`requiresRestart: true`（重启换成新代码）。

**E3 · 两阶段 TOCTOU：commit 必须做三件事，不能只对哈希。** ① 重算 sha256 与请求声明值比对（PRD 已要求，拦"用户改了本地文件再传"）；② **重新做 provider/域名推断**，并用 `providersSource: 'inferred' | 'manual'` 告知本次清单里写的是推断值还是人工值 —— 信任预览回传的 `providers` 等于让客户端决定清单内容，而清单决定闸门④的白名单；③ `id` 以 commit 请求为准**重新校验并重算 `exists`**（preview 允许改 id，缓存的 `exists` 会指错目标）。三件都做，TOCTOU 窗口收敛到"同一份 base64 在两次提交间被替换"，而那份内容无论如何都会被重算哈希，因此**充分**。

**E4 · 路径穿越：正则 + resolve 后比对，两道都要。** `PLUGIN_ID_RE` 已排除 `/`、`\`、`..` 单独成段，但正则只是白名单，不构成结构性保证（未来放宽字母表即破）。落盘/删除前统一走 `assertSafePluginDir(root, id)`：`resolve(root, id)` 后必须 `startsWith(root + sep)`，与 D-30 闸门①同款。`DELETE /plugins/:id` **尤其**要过这道 —— 它做递归删除，是唯一能毁数据的入口。

---

## 4. 关键流程时序图
> 本节为正文内嵌精简版；完整可渲染版本见 `docs/sequence-diagram.mermaid` 与 `docs/class-diagram.mermaid`。

### 4.1 安装（两阶段）

```mermaid
sequenceDiagram
  participant W as Web(PluginInstallDrawer)
  participant A as api/plugin-install-routes
  participant S as plugins/plugin-source-scan
  participant D as api/plugin-disk
  participant DB as storage/plugin-registry-repo
  W->>A: POST /install/preview {filename, contentBase64}
  A->>A: 长度/扩展名/0字节校验（1 MiB 上限）
  A->>S: scanPluginSource(text)
  S-->>A: {bytes, sha256, providers, hosts, cdnHosts, warnings}
  A->>D: readExistingManifest(id)  // 只读，不写
  D-->>A: exists? existingSha256 / existingHosts
  A-->>W: 预检结果（含 hostsAdded/hostsRemoved，canCommit）
  Note over W: 人看域名 + 勾选确认（REQ-07）
  W->>A: POST /install {..., id, sha256, overwrite?}
  A->>S: scanPluginSource(text)   // 重算，绝不信任预览结果
  A->>A: sha256 比对 → 不一致 400 install_content_changed
  A->>D: writeStaged(dir) → rename(runtime/<id>)
  A->>DB: upsertPluginRegistry(enabled=false, enabledAt=null, fingerprint)
  alt 写库失败
    A->>D: rm -rf runtime/<id>   // REQ-22 回滚，不留半装
    A-->>W: 500 install_registry_write_failed
  else 成功
    A->>DB: changeSupplierStatus(account,'disabled')  // E2：旧代码不得继续被选路
    A-->>W: {requiresRestart:true, nextAction:'enable', revoked, codeStillLoaded}
  end
```

### 4.2 卸载

```mermaid
sequenceDiagram
  participant W as Web(PluginUninstallDialog)
  participant A as api(DELETE /plugins/:id)
  participant D as api/plugin-disk
  participant DB as storage
  participant R as plugins/RuntimePluginRegistry
  W->>A: DELETE /plugins/:id（无体）
  A->>R: get(id) → 判定 codeStillLoaded
  A->>D: rm -rf plugins/runtime/<id>
  D-->>A: removed / 失败→500 uninstall_dir_failed
  A->>DB: changeSupplierStatus(account, 'disabled')   // 账户保留，绑定点数不变
  A->>DB: clearPluginCredential(pluginId, provider) × N
  A->>DB: deletePluginRegistry(pluginId)
  A->>DB: recordOperation('plugin.uninstall', id, 'ok')
  A->>R: markUninstalled(id)   // entry 保留、plugin 实例保留、present=false
  A->>A: loginSessions.discardByPlugin(id)
  A-->>W: {removed, accountDisabled, credentialsCleared, bindingsKept, codeStillLoaded, requiresRestart}
```

### 4.3 启动加载求解（A 点）

```mermaid
sequenceDiagram
  participant B as app.ts/buildApp
  participant DB as plugin-registry-repo
  participant R as loadRuntimePluginsFromDir
  participant E as plugins/RuntimePluginRegistry
  B->>DB: resolveEnabledPluginIds(db, envIds)
  DB-->>B: {enabled, backfill, shadowed}
  B->>B: shadowed 逐条 log.warn（DB 覆盖 env）
  B->>R: (registry, dir, enabled, host)
  R->>E: set(entry)（未授权者 plugin=null, error='not enabled'）
  B->>DB: backfillPluginRegistry(backfill ∩ 已加载)
  B->>E: 对每个 loaded 校验 fingerprint（REQ-21，不一致 warn）
```

---

## 5. 任务列表（按依赖顺序，5 个任务）

### T01 · 领域地基：静态扫描下沉 + `plugin_registry` 仓储（P0）
依赖：无。REQ-02 / REQ-06 / REQ-10 / REQ-19。
文件：`packages/plugins/src/plugin-source-scan.ts`（新建）、`packages/plugins/src/index.ts`（导出）、`packages/storage/src/plugin-registry-repo.ts`（新建）、`packages/storage/src/index.ts`（导出）、`scripts/plugin-install.ts`（改为导入）。
1. 把 `scripts/plugin-install.ts` 的 `providerIdFromExportName` / 导出名扫描 / `providerId` 字面量 / URL→域名 / 回环与 CDN 排除 / `buildManifest` 原样搬进 `plugin-source-scan.ts`，`analyze(path)` 拆成 `scanPluginSource(text)` 与 `scanPluginFile(path)`，**`entry` 恒为 `index.mjs`**。
2. `scripts/plugin-install.ts` 删掉这些实现改为从 `@airouter/plugins` 导入，`--verify` / `--dry-run` / `--force` 行为保持不变。**构建/路径可行性已实测**：脚本由 `tsx` 直跑，`tsx` 读根 `tsconfig.json` 的 `paths`（`@airouter/* → packages/*/src/index.ts`）解析，与 `dev-fullstack.ts` / `db-migrate.ts` 现有做法同款；包内 `main` 直接指向 `./src/index.ts`，无需先 build。唯一约束是 `scripts/` 不在任何 package 内，故不能写 `@airouter/plugins/xxx` 子路径（包 `exports` 只暴露 `.`），一切经 `index.ts` 转出。
3. 写 `plugin-registry-repo.ts` 的五个函数（`resolveEnabledPluginIds` / `backfillPluginRegistry` / `upsertPluginRegistry` / `deletePluginRegistry` / `listPluginRegistry`），`resolveEnabledPluginIds` 内部**只做覆盖、不做并集**，含注释说明并集为何是安全事故。

### T02 · 启动授权求解 + 既有路由写库（P0）
依赖：T01。REQ-10 / REQ-11 / REQ-21。
文件：`packages/api/src/app.ts`、`packages/api/src/plugin-routes.ts`、`packages/plugins/src/runtime-registry.ts`、`packages/app/src/server.ts`、`scripts/dev-fullstack.ts`。
1. `app.ts` 加 `runtimePluginEnvIds`，在 `loadRuntimePluginsFromDir` 前求解、之后回填与指纹校验（§3.2 五步），`enabledRuntimePlugins` 保留为"显式覆写"。
2. `plugin-routes.ts` 的 `enable` / `disable` 在通过既有闸门后写 `plugin_registry`；`requiredEnv` 措辞改为"可选，仅兼容层"。
3. `runtime-registry.ts` 加 `uninstalledAt`、`markUninstalled`、`presentIds`（为 T03 卸载与列表状态备好）。

### T03 · 安装 / 卸载路由（P0）
依赖：T01、T02。REQ-01/03/04/05/06/07/08/09/13/14/16/17/18/22。
文件：`packages/api/src/plugin-install-routes.ts`（新建）、`packages/api/src/plugin-disk.ts`（新建）、`packages/api/src/plugin-routes.ts`（挂载 + 列表四维字段）、`packages/plugins/src/login-session.ts`（`discardByPlugin`）。
1. `plugin-disk.ts` 提供 `assertSafePluginDir(root, id)`（正则 + `resolve` 后比对）、`readExistingManifest`、`writeStaged`、`removePluginDir`。
2. `plugin-install-routes.ts` 实现 preview / commit / DELETE（契约见 §3.3），commit 必做「重算哈希 + 重新推断 provider + 写库失败回滚」。
3. `plugin-routes.ts` 的 `GET /plugins` 为 runtime 条目补 `state/present/authorized/codeLoaded/codeResident/credentialsPresent/manifestModified` 与 `meta.restartPending`，并 `registerPluginInstallRoutes` 挂载。

### T04 · 前端：安装抽屉 / 卸载确认 / 状态口径（P0）
依赖：T03。REQ-07/08/09/12/14/15/18/20。
文件：`apps/web/src/components/PluginInstallDrawer.vue`（新建）、`apps/web/src/components/PluginUninstallDialog.vue`（新建）、`apps/web/src/plugin-status.ts`（新建）、`apps/web/src/views/PluginsView.vue`、`apps/web/src/api/client.ts`。
1. `client.ts` 加 `pluginInstallPreview` / `pluginInstall` / `pluginUninstall` 与 `PluginState`、`PluginSummary` 扩展字段（DELETE 走既有 `request`，它已带 `application/json`，满足边界）。
2. `PluginInstallDrawer.vue` 两步：选文件（前端先拦 1 MiB / 非 `.mjs`）→ 预检（id 可改、provider 可填、勾选确认、覆盖时新旧哈希与域名增删并列）。
3. `PluginsView.vue` 顶部待重启横幅（`meta.restartPending`）、状态标签统一取 `plugin-status.ts`、卡片主操作按 `state` 决定；`requiresRestart` 时**不得**自动开登录面板（D-33）。

### T05 · 测试与文档收口（P0）
依赖：T01~T04。REQ-02/12/13/20/22 + 全部回归。
文件：`packages/plugins/test/plugin-source-scan.test.ts`、`packages/storage/test/plugin-registry-repo.test.ts`、`packages/api/test/plugin-install.test.ts`、`packages/api/test/plugin-uninstall.test.ts`、`plugins/README.md`、`docs/00-文档总览与决策口径.md`（登记 D-34）。
1. 回到回归矩阵：求解四情形、preview 不写盘（mtime 断言）、超限/非 mjs/0 字节、id 非法与保留名、无 provider 阻断、覆盖撤销、内容变更 400、卸载四条后果（绑定数不变）、代码驻留不 500。
2. 修订 `plugins/README.md`（落盘名 `index.mjs`、界面安装为主路径、`RUNTIME_PLUGINS` 降级），并在 `docs/00` 补一条 D-34 裁决记录。
3. 跑 `pnpm check:all`（含 `check:lines` 175 文件 ≤800、`check:traps` 97 列 / 14 表）与 `check:web`。

**依赖图**

```mermaid
graph LR
  T01[T01 领域地基] --> T02[T02 授权求解+写库]
  T02 --> T03[T03 安装/卸载路由]
  T03 --> T04[T04 前端]
  T01 --> T03
  T04 --> T05[T05 测试与文档]
  T03 --> T05
```

---

## 6. 依赖包变化

**不新增任何 npm 依赖。** ① JSON + base64 已满足上传（REQ-16），无需 `@fastify/multipart`；② 哈希用 `node:crypto`；③ 递归删除用 `node:fs/promises.rm`；④ 前端复用 `AppButton` / `DataTable` / `state/ui`。`plugin_registry` 读写走既有 `drizzle-orm`。**不加列 → 不新增迁移 SQL**（`check:traps` 的 97 列映射与 14 张表不变）。

---

## 7. 共享知识 / 跨文件约定

- **错误体**统一 `errorBody(code, message, traceId, details)`；**不新增 `ERROR_CODES` 项**，细分原因一律放 `details.reason`：`install_too_large` / `install_not_mjs` / `install_empty` / `install_bad_id` / `install_reserved_id` / `install_no_provider` / `install_content_changed` / `install_exists_requires_overwrite` / `install_write_failed` / `install_registry_write_failed` / `uninstall_dir_failed`。`message` 用中文，且必须指向真因（例：「文件 1.3 MB 超过 1 MiB 上限，不做截断，请自行精简」）。
- **1 MiB 上限**（1,048,576 B）作用在**解码后的字节数**上，用显式长度校验，**不动全局 bodyLimit**；base64 体积约为 1.37 倍，路由级不设 `bodyLimit`，靠解码后校验 + 全局 64 MiB 兜底。
- **落盘名恒 `index.mjs`**，`manifest.runtime.entry` 恒 `index.mjs`；原始文件名只进响应 `originalFilename`，**绝不参与路径**。
- **id 校验两道**：`PLUGIN_ID_RE` + `RESERVED_PLUGIN_IDS`；落盘前再 `resolve` 后比对父目录（D-30 闸门①同款双保险）。
- **`plugin_registry.permissions` 存清单 `permissions` 原样**（四个字段），不夹带其它信息；`fingerprint` = **入口文件 sha256 前 16 位**（与运行时 `pinnedSha256` 同源，可直接比对，见 §8-1）。
- **时间** `enabled_at` 用 `utc()` 列、写 `new Date()`，响应里 ISO 8601；**`enabled` 字段语义不动**（= 代码是否在进程里），新增 `authorized` 承载 DB 授权，避免破坏既有前端与回归。
- **文案铁律**（PRD §3.2）：禁止「安装成功」「已生效」「点击即可使用」；只允许「已安装，重启后生效」。`requiresRestart: true` 时前端**不打开登录面板**。
- **不 import 插件代码**：任何新增路径都只允许 `scanPluginSource(text)`；`preview` 与 `commit` 共用同一函数，禁止"为了拿 provider 先 import 试试"。

---

## 8. 待明确事项（需 team-lead 拍板，已给建议）

1. **`fingerprint` 口径**：PRD REQ-10 写「清单 sha256 前 16 位」，但 REQ-21 要拿它与磁盘比对 —— 清单文件自身的 sha256 会因格式化/换行抖动，而**入口文件 sha256**（即 `manifest.runtime.sha256`）才是"你同意的哪份代码"。建议取**入口 sha256 前 16 位**，响应里明确叫 `pinnedSha256`。
2. **卸载后 entry 常驻内存**：为满足 REQ-14「列表里不消失」，注册表保留 entry 直到重启，代价是插件实例与其闭包（含 token 引用）继续驻留。建议接受（这是"如实告知"的代价）并暴露 `codeResident`；若要求卸载即腾内存，只能放弃"列表可见"，二者不可兼得。
3. **覆盖安装是否顺带停用账户**：建议**停用** —— 否则重启前旧代码仍在内存、账户仍 active，会继续拿旧代码投递，而界面显示"已撤销授权"。停在「已停止 · 代码驻留」比「已启用 · 待重启」更诚实。

---

## 9. D-36 增量 · 在线插件市场（不推翻前八节）

**需求方纠正了安装来源**：不是上传 `.mjs`，而是从 magpie 社区目录**选择**安装，并明确选了「在线市场」。前八节的两阶段 preview/commit、DB 授权求解、卸载语义、四维状态**全部不变**；本节只替换「第 1 步的文件从哪来」。

### 9.1 关键事实（决定了不做适配层）

- magpie 的 Discover 列表来自 `https://raw.githubusercontent.com/magpie-community/plugins/main/registry.json`（`internal/plugin/market.go:44`），本机实测该域名超时；`cdn.jsdelivr.net` / `registry.npmjs.org` / `api.github.com` 均可达。
- 线上 `registry.json` 有 117 条，其中 44 条是 `@magpie-community` 的 provider 类。
- 社区包 `exports` 指向 `opencode2.mjs`（导出 `setup`），但 `index.mjs` 导出 `XxxAuthPlugin` 且带 `auth.loader(getAuth)` —— **与 `runtime.ts` 的 `pickPluginExports` / `runtime-adapter.ts` 契约一致**。所以装 `index.mjs` 单文件即可，不需要 Bun、不需要 tarball 解包、不需要适配层。
- 现有 `plugins/runtime/autoclaw/index.mjs` 就是社区 `index.mjs` 的一个版本（109 KB vs 78 KB），这条同源关系让"市场装上就能加载"有了实证，而不是假设。

### 9.2 新增文件与装配点

| 类型 | 路径 | 职责 | 行数 |
|---|---|---|---|
| 新建 | `packages/api/src/plugin-marketplace-routes.ts` | 目录拉取/缓存/解析、源码下载与形状校验；**不写盘不写库** | ~400 |
| 新建 | `packages/api/src/plugin-marketplace-snapshot.ts` | 44 条 provider 类内置快照（目录源不可达时如实标注） | ~66 |
| 新建 | `apps/web/src/api/marketplace-types.ts` | 三组契约类型（`client.ts` 已贴 800 行门禁） | ~55 |
| 新建 | `apps/web/src/components/PluginMarketplacePicker.vue` | 搜索/筛选/列表/选中，emit 给抽屉 | ~190 |
| 修改 | `apps/web/src/components/PluginInstallDrawer.vue` | 第 1 步双 Tab；市场选中 → fetch → 复用 `runPreview()` | 546 → ~645 |
| 修改 | `packages/api/src/plugin-routes.ts` / `app.ts` | 挂路由（共用 `pluginDir` 与 `guard`）、`marketplaceFetchImpl` 注入 | 各 +10 |
| 新建 | `packages/api/test/plugin-marketplace.test.ts` | 21 条：目录解析/缓存/离线快照、SSRF、体积/编码/契约、端到端 preview→commit | ~300 |

### 9.3 时序（关键：下载与落盘之间必须还有一次预检）

```
Web Picker   API marketplace     固定源              API install
    |  GET /marketplace  |          |                    |
    |------------------->| 拉 registry.json (缓存 10m)  |
    |  entries[]         |--------->|                    |
    |                    |<---------|                    |
    |  POST /marketplace/fetch {package}                 |
    |------------------->| npm metadata → 版本          |
    |                    | 下载 index.mjs (固定 URL)    |
    |                    | 静态扫描 + sha256，不落盘     |
    |  {filename, contentBase64, provenance}            |
    |<-------------------|                             |
    |  POST /plugins/install/preview（同一份 base64）    |
    |-------------------------------------------------->| 静态扫描、exists、域名差异
    |  POST /plugins/install（勾选后，重算哈希再落盘）    |
    |-------------------------------------------------->| writeStaged → upsert registry
```

**为什么不让 fetch 直接落盘**：一旦合并，就多出一条"从网上装"的旁路，而这条旁路没有 `acknowledged`、没有新旧域名对比、没有覆盖撤销。复用 preview/commit 是这次设计里唯一正确的选择。

### 9.4 安全裁决（D-11 被显式放宽后的替代防护）

| 风险 | 处理 |
|---|---|
| 管理面变 SSRF 代理 | 请求体只认 `package`；`url`/`baseURL` 字段忽略；包名须在当前目录内且匹配 `@magpie-community/<合法字符>`；URL 全由常量前缀拼出 |
| 目录被篡改注入恶意条目 | 只保留 `kind` 缺省/provider 类、包名白名单、字段截断、最多 200 条；目录**不携带代码**，代码仍单独下载并静态扫描 |
| 下载到非插件/二进制/超大文件 | 1 MiB、UTF-8 往返、必须有 `XxxAuthPlugin` 导出，任一不过 400 |
| 供应链完整性被高估 | 单文件无可比对的 npm `dist.integrity`；如实展示本次 sha256 + 来源 URL，文案写明「来源固定不代表代码可信」；commit 重算 |
| 离线时谎报新鲜度 | 主源 → GitHub contents API → 内置快照，逐级降级并标 `source`/`stale`/`snapshotDate` |
| 想彻底断网 | `AIROUTER_PLUGIN_MARKETPLACE=off`（fetch 返回 403） |

### 9.5 不做的事

不做 npm tarball + `dist.integrity` 校验（本版装的是单文件，没有可比对物，见 §9.4）；不做自动更新已安装插件；不做插件运行时的 Bun 兼容层；不加载目录条目里的外链图标；不从 GitHub topic / npm search 扩展目录（只认社区仓 `registry.json`）。

## 10. 一个插件登录多个账号（D-37）

### 10.1 卡点不在账户表

需求方问「一个插件只能登录一个账户吗，理论上可以登录多个」。核查结论是：**底座本来就支持**（`accounts` 无唯一约束，FR-10 候选展开按账户 + Key 粒度，`alias_bindings` 按 `accountPk`），四道卡点全在凭据建模：

| # | 卡点 | 后果 |
|---|---|---|
| ① | `plugin_credentials` 唯一键 `(plugin_id, provider)`，`setPluginCredential` 是 upsert | 再登一次覆盖旧 token；界面「重新登录」不是「加一个账号」 |
| ② | 账户行只有 `plugin_provider`，没有「读哪份凭据」的键 | 建 N 条账户也共用一行 token，只是把同一个账号重试 N 次 |
| ③ | 启用 `.find(providerType === 'plugin:<id>')` 只建一条账户，`plugin_provider` 写死第一个 provider | 双通道插件的第二通道登录后没有候选指向它 |
| ④ | 登出按 `(plugin, provider)` 清整行 | 多账号下退一个、全掉线 |

### 10.2 槽位模型

```
accounts(plugin_provider, plugin_slot)  ──→  plugin_credentials(plugin_id, provider, slot)
                    │                                        │
                    └── 候选展开带 pluginSlot ────────────────┘
                                      ↓
                    credentialStoreOf(db, slot) → loader(getAuth) → fetch
```

- `slot` 由服务端生成 8 位短 id；`default` 是单账号时代的遗留槽位，迁移 `0005` 用列默认值把所有老行落进去，账户的 `plugin_slot` 留 `null`（按 default 解释）。**升级前后行为逐字一致**。
- 唯一键改三列后，「重新登录」= 传已有 slot 覆盖那一行；「新增账号登录」= 传新 slot 插入新行。两者共用 `setPluginCredential`，由调用方决定 slot，仓储层不猜。
- 不用插件返回的 `accountId` 当主键：它可能为空、是打码手机号、或在续期时变化，拿它当键会把「重新登录」悄悄变成「又多一个账号」。
- `credentialStoreOf(db, slot)` 把槽位绑在闭包里，`CredentialStorePort` / `preparePluginDispatch` / plugins 包**一行未改** —— 一次投递只可能属于一个账户，没必要让 plugins 包知道存储概念。

### 10.3 最隐蔽的一处：插件 `client.auth.set` 不知道账号

插件工厂在 `buildApp` 里拿到 `client.auth.set(provider, auth)`，这是**进程级共享**函数，参数里没有账号信息。真实插件（含本项目 fixture）在登录 callback 里会调它回写凭据。多账号时若不处理：

> 给账号 B 登录 → 插件把 B 的 token 写进 `default`（覆盖账号 A）→ 会话随后按 B 的 slot 再写一份 → 界面两个账号都显示正常，直到 A 的下一次请求才被发现。

用 `AsyncLocalStorage`（`plugin-slot-context.ts`）把槽位沿异步链传下去：登录 `/auth/start`、`/sessions/:sid/code` 与数据面 `resolvePluginTarget` 都用 `run(slot, ...)` 包住插件调用；`auto` 型 OAuth 的后台 callback 与续期回调会继承同一上下文。没有上下文时（例如启动阶段插件自行回写）才回落 `default`。

这条修复配了变异验证：把 `app.ts` 里的 `pluginSlotContext.getStore()` 改回常量 `default`，回归「给新账号登录不污染 default」立即变红，证明断言不是摆设。

### 10.4 语义边界

| 动作 | 带 slot | 不带 slot |
|---|---|---|
| `DELETE /plugins/:id/auth` | 只登出那一个账号 | 清该 provider / 整个插件的全部凭据（卸载、全部退出的老语义） |
| `POST /plugins/:id/enable` | — | 每个声明的 provider 各建/复用一条 `default` 账户，幂等 |
| `POST /plugins/:id/disable` | — | 该插件下**所有**账户标 `disabled` |
| `DELETE /plugins/:id/accounts/:pk` | 删账户 + 只清它那份凭据 | 若同槽位还被别的账户引用则**保留凭据**，避免删 A 把 B 挤下线 |

新增账号只建账户与占位 Key，**不自动建别名绑定**（FR-24：插件不替使用者改选路），所以要让它真正参与投递，仍需到「智能路由」手工绑定。账号创建后界面直接打开登录抽屉，避免留下一个永远「待登录」的空账号。

### 10.5 已知边界

插件实例按 provider 共享，多账号共用同一个 `LoadedRuntimePlugin` 实例；`loader(getAuth)` 每次投递都会重新调用并绑上对应 token，所以凭据不会串，但**插件自己若在闭包里缓存了账号级状态**（余额、设备号等），本版不做实例隔离。此外 `plugin_credentials` 可能出现「有凭据、无账户引用」的孤儿行（例如调用方直接写库）；列表按账户展示，因此这类行在界面上不可见，卸载会清掉它们。

**运维注意**：`scripts/dev-fullstack.ts` 在持久化模式（`dev:local`）下只要检测到库里已有表就**跳过全部迁移**（因为 `CREATE TABLE` 没有 `IF NOT EXISTS`）。因此包含 DDL 的升级（本次 `0005`）必须对 `data/pglite` 单独执行该增量 SQL 后再启动，否则新代码会因缺列而 500；内存库与测试库会自动跑全量迁移，不受影响。

