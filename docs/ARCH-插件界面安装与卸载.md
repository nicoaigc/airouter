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
- 社区包 `exports` 指向 `opencode2.mjs`（导出 `setup`），但 `index.mjs` 导出 `XxxAuthPlugin` 且带 `auth.loader(getAuth)` —— **与 `runtime.ts` 的 `pickPluginExports` / `runtime-adapter.ts` 契约一致**。不需要 Bun、不需要 tarball 解包、不需要适配层。**但「装 `index.mjs` 单文件即可」这句在 D-39 被证伪**：不少包把工具函数拆进同目录兄弟文件（minimax 的依赖闭包见 §12），只装入口会在 import 阶段炸。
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
| 供应链完整性被高估 | 装的是包内文件集合（D-39 起为入口 + 依赖闭包），没有可比对的 npm `dist.integrity`（针对 tgz）；如实展示**每个文件**的本次 sha256 + 固定源 URL，文案写明「来源固定不代表代码可信」；commit 逐文件重算 |
| 离线时谎报新鲜度 | 主源 → GitHub contents API → 内置快照，逐级降级并标 `source`/`stale`/`snapshotDate` |
| 想彻底断网 | `AIROUTER_PLUGIN_MARKETPLACE=off`（fetch 返回 403） |

### 9.5 不做的事

不做 npm tarball + `dist.integrity` 校验（装的是包内文件集合，没有可比对物，见 §9.4 / §12）；不做自动更新已安装插件；不做插件运行时的 Bun 兼容层；不加载目录条目里的外链图标；不从 GitHub topic / npm search 扩展目录（只认社区仓 `registry.json`）。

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

---

## 11. 立即生效、供应商只读与登录自愈（D-38）

### 11.1 为什么「新增」可以热加载而「替换」不能

旧实现在 `plugin-routes.ts` 的 enable 分支里写着「不能就地加载代码：`import()` 一个新插件需要热替换注册表里所有引用」，这句话把两件事混为一谈了：

| 情形 | 注册表变化 | 是否安全 |
|---|---|---|
| 新 id（从未进过进程） | `Map.set` 一条新 entry | ✅ 单调变好：`findByProvider` 多一个可选项，在途请求手里握着的 fetch 是旧实例产出的，不受影响 |
| 同 id 覆盖（已有 `plugin` 实例） | 要换掉旧实例 | ❌ Node 无法 unloading 已 import 的 ESM，旧闭包仍持有 token；假装换掉就是谎报 |

因此 `createPluginHotLoader` 只在 `entry.plugin === null` 时动手，命中 `stale_code` 就如实要求重启。

### 11.2 装配与触发点

```
buildApp
 ├─ createPluginAuthHost({ db, runtimeRegistry, log })   ← 启动加载与热加载共用同一个 auth.set
 ├─ loadRuntimePluginsFromDir(..., pluginAuthHost)        ← 原有启动路径
 ├─ createPluginHotLoader({ ..., host: pluginAuthHost })  ← 新增
 └─ registerPluginRoutes({ hotLoader })
      ├─ POST /plugins/:id/enable        写库授权后 → ensureLoaded
      ├─ GET  /plugins/:id/auth          面板打开前 → ensureLoaded（自愈历史待重启插件）
      ├─ POST /plugins/:id/auth/start    兜底 → ensureLoaded
      └─ POST /plugins/:id/accounts     建账号前 → ensureLoaded + 失败原因回给界面
```

抽 `plugin-auth-host.ts` 不只是为了行数：`client.auth.set` 依赖 D-37 的 `AsyncLocalStorage` 槽位上下文，两处各写一份会让「启动加载的插件续期」与「热加载的插件续期」落到不同口径，而差别只在 token 轮换之后才暴露。`plugin-route-utils.ts` 同理，只放两个无状态工具函数。

### 11.3 四道判定（顺序不能交换）

1. **授权**：`listPluginRegistry(db)` 里该 id 的 `enabled === true`。env 不参与 —— 与启动求解「DB 覆盖 env」同口径。没有这一行，任何 GET 都不得把磁盘代码 import 进进程。
2. **驻留指纹**：若 `entry.plugin` 已存在，比对 DB `fingerprint` 与**内存清单**的 sha256 前 16 位；不一致 → `stale_code`（覆盖安装的真实形态），不是 `already_loaded`。
3. **磁盘指纹**：`readValidatedManifest`（含路径穿越校验）→ 比对 DB `fingerprint` 与磁盘清单 sha256 前 16 位；不一致 → `fingerprint_mismatch`。
4. **文件字节**：`loadRuntimePlugin` 内部再校 `fileSha256(entry) === 清单 sha256`、路径闸门、`acknowledgedCode: true`（由 DB 授权代表）。

成功后 `registry.set` 写 `loadOutcome:'loaded'`，列表的 `awaiting_restart` 自然消失、`meta.restartPending` 归零。并发用 `Map<string, Promise>` 按 id 上锁，成功失败都释放；重复请求返回同一个插件实例引用。

失败**不回滚启用**：授权与账户都是有效状态，界面会如实显示待重启；回滚整次启用反而让使用者看不到「差在哪」。

### 11.4 供应商只读放在 HTTP 层，不进 admin 业务函数

`admin-routes.ts` 的 `requireEditableSupplier` 判定 `providerType.startsWith('plugin:') || pluginProvider !== null`（取并集，兼容老数据），抛 `AdminError.forbidden` → 403 `plugin_managed_readonly`。覆盖 PATCH / enable / disable / DELETE / POST keys，Key 级端点用 `getAccountKey` 反查所属账户；`GET keys` 仍放行。`requireEditableKey` 同理。

**为什么不拦在 `patchSupplier` 里**：`plugin-routes.ts` 的启用/停用流程直接调 `patchSupplier` / `changeSupplierStatus` 刷新自己建的账户，那是合法的内部写。守卫放进业务函数会把自家流程挡死，除非给每个内部调用点加豁免参数 —— 那反而把"哪些写入是合法的"散落到各处。`POST /suppliers` 另加一条：不允许手工新建 `plugin:*` 账户（它没有凭据关联）。

### 11.5 账户补齐

`ensurePluginAccounts(db, id, manifest)` 在热加载成功后调用：该插件**零账户**时按每个声明的 provider 建 default 槽位账户（占位 Key + `plugin_provider` + `plugin_slot = default`）。只在零账户时补：使用者在插件页删掉某个账号是合法操作，每刷新一次就加回来会把删除按钮做成假的。

「已启用却零账户」是坏状态 —— 候选展开按「账户 + Key」粒度，没账户就永远进不了选路，界面却显示插件 ready。历史数据可能因误删、清库、早期版本升级而缺行，加载成功正是补它的时机。

### 11.6 验证要点

- 变异验证：把 `GET /plugins/:id/auth` 里的 `ensureLoaded` 改成常量，`plugin-hot-load.test.ts` 立刻 5 条变红（自愈加载、幂等、指纹拒绝、账户补齐等）。
- 测试夹具里原本放在**模块顶层**的裸 `fetch('https://…')`（给静态扫描识别域名用）全部改成 `void 'https://…'`：热加载会真的 import 这些文件，裸 fetch 会产生 `ENOTFOUND` 未处理拒绝。改后扫描器仍从同一段文本抓到相同域名，断言不变。
- 6 处「启用后必须重启」的旧口径断言改写为新行为；`requiresRestart` 分支改由「只改入口文件、不动清单」构造的 `sha256_mismatch` 场景守住。



---

## 12. 多文件插件包（D-39）

### 12.1 为什么必须改安装协议

D-38 把热加载打通后，minimax 仍 `import_failed: Cannot find module ./connector-tools.mjs`。
根因不在热加载，而在 D-36 的来源模型：

```text
index.mjs            → ./connector-tools.mjs  ./web-tools.mjs  ./native.mjs
native.mjs           → ./connector-tools.mjs
connector-tools.mjs  → new URL("./matrix-tools.json", import.meta.url)
```

只下载 `index.mjs` 会装出一个**永远加载不了**的包，而安装响应按旧口径回「已安装」。
所以修复点是「安装时能带上一组同目录依赖」，且这组依赖必须和入口受**同等**约束。

### 12.2 装配图

```text
POST /plugins/marketplace/fetch
  ├─ getBytes(固定源 / index.mjs)
  ├─ scanRelativeRefs(entry) ──→ downloadClosure(同一 base / 同一版本)
  │    └─ 每个依赖再 scanRelativeRefs → 传递闭包，逐文件 sha256
  └─ { contentBase64, files[], provenance.files[] }   ← 不落盘

前端持有 base64 ──→ POST /plugins/install/preview
  ├─ decodePackageFiles(逐文件形状/名字/体积/UTF-8)
  ├─ checkDependencyClosure(entry + 所有依赖)
  └─ { files[{name,bytes,sha256}], missingDependencies, unsupportedDependencies }

POST /plugins/install (commit)
  ├─ decodePackageFiles(requireDeclaredSha256: true)  ← 重算并比对每个哈希
  ├─ checkDependencyClosure → 缺依赖 / 装不了的引用一律 400
  ├─ buildRuntimeManifest({ files }) → manifest.runtime.files[] 钉实测哈希
  └─ writeStaged(root, id, entry, manifestJson, extraFiles)   ← 同一 staging 一次 rename

loadRuntimePlugin (闸门②)
  ├─ ②a 入口 sha256
  ├─ ②b 逐文件复核 rt.files[] 的 sha256 + 同目录结构性校验
  └─ ②c 从入口源码求传递闭包，凡被 import 却没钉住 → dependency_not_pinned
```

### 12.3 为什么闸门②c 不能省

②b 复核的是「清单写了哪些文件」。若入口 `import "./helper.mjs"` 而清单
`runtime.files: []`，②b 一条也查不到 —— helper 就是一份完全没被钉哈希、
也没在预检页出现过的可执行代码，等于绕过了闸门②。②c 反过来**从代码出发**求闭包：
清单必须覆盖所有静态可判定的相对引用，否则拒绝加载。这样即使清单是 CLI 装的、
手工改的、或从旧版本遗留的，也不会悄悄执行未审文件。

`../`、子目录、非 `.mjs`/`.json` 的引用同样在这里拒绝。安装期就报
`install_unsupported_dependency` 并点名，比等到 `import_failed` 再猜原因清楚得多。

### 12.4 落盘原子性

`writeStaged` 把入口、全部依赖、清单写进**同一个** `.staging-*` 目录，再整体
`rename` 成目标目录。这样不会出现「入口已换、依赖还是旧的」窗口。两道名字校验：
`plugin-package.ts` 的正则 + 保留名，`writeStaged` 里 `resolve` 后再比一次父目录
（`dirname(target) === stagingRoot`）—— 与 D-30 闸门①同款双保险。

`index.mjs` / `manifest.json` 被列为依赖保留名：允许它们就等于让请求体覆盖入口
或整份权限清单（后者能直接改写 `permissions.allowedOutboundHosts` 与 provider）。

### 12.5 与既有决策的边界

- **不改** D-30 四道闸门、D-34 两阶段（服务端无临时上传目录，base64 仍留在前端）、
  DB 覆盖 env 的授权求解、卸载四后果、四维状态模型、D-38 热加载。
- **修订** D-36 的「单文件」假设与 D-38 的 commit 文案（装完不再说「重启后生效」）。
- **不放宽**供应链：没有 tarball 的 `dist.integrity` 可比对，每个文件钉的是
  「本次实际下载的 sha256」，保证的是启用后不被替换，不是发布者可信。
- **残余风险**：静态扫描只认字面量相对引用，运行时拼接的动态 import 既不会出现在
  预检页也不会被②c 拦住；这仍在 D-30「同权限 + 知情同意」已承认的范围内。

---

## 13. provider id 消歧与「声明变更」（D-40）

### 13.1 故障链：三处都"成功"，只有登录方式是空的

D-39 装完 minimax，`/auth` 返回 `loaded: true`、`loadError: null`，但每个 provider 的
`methods` 都是空数组。逐层查下去，每一层单独看都"正常"：

| 层 | 看到的事实 | 为什么不够 |
|---|---|---|
| 安装 | `scanPluginSource` 推出 `providers: ['mini-max-code', ...]` | 从 `MiniMaxCodeAuthPlugin` 反推，连字符位置是猜的 |
| 加载 | `pickPluginExports` 宽松匹配 `lower.startsWith(camel.toLowerCase())` 命中导出名 | 名字"足够像"，于是插件实例化成功 |
| 鉴权 | `LoginSessionManager.methodsOf` 要求 `auth.provider === provider` | 插件自称 `minimax-code`，清单写 `mini-max-code` → 返回 `[]` |

`methodsOf` 那道严格比对是对的：拿一个 provider 的登录方式去登另一个通道，
凭据会存到错误的名下。**错的是上游把 id 猜错了。**

### 13.2 为什么只能靠字面量

`MiniMaxCode` 是 `minimax-code`、`mini-max-code` 还是 `mini-maxcode`？驼峰本身不携带
这个信息 —— 归一化（去掉 `-` / `.` / `_` 再小写）之后三者完全相同，所以无法从导出名
恢复连字符位置。但名字**确实写在源码里**（minimax 的 `SITES` 表里就有 `id: "minimax-code"`）。

```ts
export function resolveProviderId(exportName: string, literals: readonly string[]): string | null {
  const naive = providerIdFromExportName(exportName);   // mini-max-code
  if (naive === null) return null;
  const target = normalizeProviderShape(exportName.slice(0, -'AuthPlugin'.length));
  const candidates = [...new Set(literals.filter((l) => normalizeProviderShape(l) === target))];
  if (candidates.length === 1) return candidates[0]!;    // minimax-code ← 唯一命中
  if (candidates.includes(naive)) return naive;
  return naive;                                          // 多候选/无候选：不猜
}
```

三条边界：

- **只收小写开头的短字面量**。provider id 必须小写，否则 `{Camel}AuthPlugin` 的
  往返不唯一（`Autoclaw` 与 `autoclaw` 会撞同一个导出名）；大写开头的一定是别的
  东西（类型名、UI 文案），收进来只会增加误判。
- **多候选时不猜**。`mini-max-code` 与 `minimax-code` 同时出现在源码里时保留朴素值，
  并在 `warnings` 里点名两者 —— 让人去预检页的 provider 输入框改一个字，
  比让系统猜错、然后表现为"不支持登录"要好。
- **无候选时同样保留朴素值**。大多数插件（`AutoclawCn` / `GithubCopilot`）的朴素切分
  本来就是对的，这条路径必须逐字不变，否则会把已经能用的插件改坏。

### 13.3 声明变更 ≠ 已加载

修好推断后有个新坑：入口文件**一个字节都没动**，只有清单的 `providers` 变了。
热加载器原本只看入口哈希，于是回 `already_loaded` —— 进程里仍是按旧 provider
实例化的对象，界面继续显示"已加载"、`methods` 继续为空。

这与 D-38 的 `stale_code` 是同一类谎报（"说是新的、跑的是旧的"），只是比对维度不同：
D-38 比的是入口代码，这里比的是**声明**。所以补一条：

```ts
if (entry?.plugin) {
  /* 入口哈希已比对过（不同 → stale_code），这里再比一次声明 */
  const memoryProviders = entry.manifest.runtime?.providers ?? [];
  const diskNow = await readValidatedManifest(root, pluginId);
  if (diskNow.ok && !sameSet(memoryProviders, diskNow.manifest.runtime?.providers ?? [])) {
    return { ok: false, status: 'stale_code',
      reason: `清单声明的 provider 已改为 …，但进程里仍是按 … 实例化的旧对象；…必须重启服务` };
  }
  return { ok: true, status: 'already_loaded' };
}
```

provider 决定登录方式与选路通道，换不掉就是换不掉 —— `stale_code` 与 D-38 共用同一个
状态值，因为使用者要做的动作完全相同（重启），不需要为"为什么"多造一个状态。

### 13.4 验证

- 纯函数层：minimax 真实形状 → 两个 provider 各自解析为 `minimax-code` /
  `minimax-code-global`；无候选、多候选、大写字面量三种边界各有断言。
- 热加载层：改清单 `providers` 后 `stale_code` 且原因含新 provider 名；provider 一致时
  仍回 `already_loaded`（不误报，否则每次请求都会要求重启）。
- 真机：`state=loaded_no_credential`、`meta.loadFailed=0`、两个 provider 各 1 个
  `oauth` 方式、`POST /auth/start` 返回真实设备授权（`user_code` 可见）。

---

## 14. 账号与登录的层级（D-41）

### 14.1 结构错误：两个平级入口

D-37 把"一个插件多个账号"做出来了，但界面把两件事放在同一层：

```text
[插件卡片]
   ├─ 「登录」   ← 不指定账号，隐式落到 default 槽位
   └─ 「账号」   ← 打开账号列表，在行内登录
```

两者都通向登录，但「登录」是个**插件级**动作。多账号下它有三个具体问题：

1. **说不清登的是谁。** 使用者点它时没有任何线索指向某个账号。
2. **它会安静改掉 `default`。** 那个槽位的凭据被覆盖，而界面上看不出发生了什么。
3. **它让"先建账号再登录"这条正确顺序变得可选。** 既然不建账号也能点登录，
   数据层就会出现"有凭据、没账号"—— 现场 `autoclaw` 正是这个状态。

正确层级是单一方向：**插件 → 账号 → 登录**。登录按钮只属于账号行。

### 14.2 前端：合并成一个动作

`PrimaryAction` 里 `login` / `credentials` 合并为 `accounts`，卡片只留一个入口：

| 状态 | 标签 | 主操作 |
|---|---|---|
| `loaded_no_credential` | 运行中 · 未登录 | `accounts` |
| `ready` | 可用 | `accounts` |

状态文案仍然区分（未登录 / 可用），但下一步动作相同 —— 打开账号列表，
看**具体哪个账号**差凭据。`runPrimary` 里因此不再有 `openLogin`。

顺带删掉 `PluginsView` 里的插件级登录抽屉：`PluginLoginDrawer` 现在只由
`PluginAccountList` 持有，且必须传 `slot`。启用成功后的引导也从
"打开登录"改成"打开账号列表"。

### 14.3 后端：账号概况必须由服务端算

`buildPluginListView` 新增 `accountCount` / `loggedInCount`：

```ts
// accounts 按 plugin: 前缀归组；(pluginId, provider, slot) → 有无凭据
const credKey = (p, provider, slot) => `${p}\u0000${provider}\u0000${slot}`;
// 账号行有 provider 且该 (provider, slot) 有凭据 → 算这个账号已登录
```

为什么不能用现成的 `credentialsPresent`：它是**插件级布尔**，无法区分
「两个账号里只有一个登录了」。那种情况下它会说"有凭据"，
而卡片如果照着说"可用"，另一个账号的登录缺失就被掩盖了。

### 14.4 数据层：凭据不能没有容器

`ensurePluginAccounts` 增加一段前置逻辑：遍历 `plugin_credentials`，
凡 `(provider, slot)` 没有对应账号的，就按它补一个（名字标注「（已登录）」）。
补完才走原有的"零账号时按 provider 补齐"——后者仍只在**完全没有账号**时执行，
否则会把使用者删掉的账号复活。

**最隐蔽的一处**：这段逻辑原先只挂在 `doLoad` 的"加载成功"分支上。
而 `autoclaw` 每次启动就已加载 → 每次都走 `already_loaded` 那条捷径 →
每次都跳过补齐，孤儿凭据永远不修。所以 `already_loaded` 分支也要调一次：

```ts
const accountsCreated = await ensurePluginAccounts(db, pluginId, entry.manifest);
return accountsCreated > 0
  ? { ok: true, status: 'already_loaded', accountsCreated }
  : { ok: true, status: 'already_loaded' };
```

代价是每次 `already_loaded` 多查一次账号与凭据；相比"有一份可用 token
却永远用不上"，这个成本可以接受。

### 14.5 验证

- 服务端：零账号报 `0/0`；建两个账号后只给一个写凭据 → `1/2`，
  且插件级 `credentialsPresent=true`（证明它说不清这件事）。
- 孤儿补齐：只写凭据不建账号 → 补齐 1 条，`pluginProvider` / `pluginSlot` 与凭据一致；
  已有其它账号时不重复补建。
- `already_loaded` 路径：先加载、再删账号、再写凭据 → 第二次 `ensureLoaded`
  仍走 `already_loaded`，但 `accountsCreated=1`。
- 变异验证：关掉孤儿循环、把 `loggedInCount` 恒置 0，两处都会立刻变红。
- 真机：`autoclaw` 从 `accounts=0 / loggedIn=0` 变为 `accounts=1 / loggedIn=1`，
  凭据仍 `hasAccess=true`。

---

## 15. provider 改名后的账户/凭据对齐（D-42）

### 15.1 一条完整的静默失效链

D-40 把清单的 provider 从 `mini-max-code` 修成 `minimax-code`，但账户行
`accounts.plugin_provider` 仍写旧名。两个名字指向同一个通道，字符串却不同，
于是每一步"看起来都正常"：

```text
账户行          plugin_provider = 'mini-max-code'
登录抽屉        initialProvider = 'mini-max-code'
                → 不在 state.methods 里 → 兜底选 'minimax-code'（正确！）
                → 但下拉框因 initialProvider 有值被 disabled，使用者无法纠正
凭据写入        (minimax-code, default)          ← 新名
账户视图读      (mini-max-code, default)         ← 旧名 → 读不到，loggedIn=false
候选展开       按账户的 plugin_provider 取 token → 同样取不到
```

结果：**登录走完了，回来还是「待登录」**，而没有任何一处报错。
这与 D-40 是同一类失效（名字对不上），但方向相反 —— D-40 修的是"推断出什么"，
这里修的是"早已写进库的旧值怎么办"。

### 15.2 判据：归一形态，而不是字符串相等

字符串相等正是失效的那一格，不能用它判。归一形态（去掉 `-` / `_` / `.` 再小写）
能同时满足两个要求：

| 对比 | 归一后 | 结论 |
|---|---|---|
| `mini-max-code` vs `minimax-code` | 相同 | 同一个通道，可改写 |
| `minimax-code` vs `minimax-code-global` | **不同** | 国内/国际两条通道，绝不互换 |

第二条是硬约束：把国内凭据搬到国际通道上，表现是"token 无效"，
比读不到更难查。

### 15.3 账户与凭据必须一起搬

只改账户不改凭据，会出现账户说 `(minimax-code, default)`、凭据还在
`(mini-max-code, default)` —— 仍然是取不到，只是换了个方向。所以：

```ts
// 1) 账户
for (const a of existing) {
  const target = canonicalProvider(a.pluginProvider);
  if (target && target !== a.pluginProvider) await setAccountPluginProvider(db, a.accountPk, target);
}
// 2) 凭据：先在新名下写一份完整副本（含 refresh），再删旧的
for (const c of credsNow) {
  const target = canonicalProvider(c.provider);
  if (!target || target === c.provider) continue;
  const full = await getPluginCredential(db, pluginId, c.provider, slot);
  await setPluginCredential(db, { ...toWrite(full), provider: target });
  await clearPluginCredential(db, pluginId, c.provider, slot);
}
```

`refresh` 必须一起搬：只搬 access 的话，token 到期后无法续期，
症状会延后到几小时后才出现 —— 那时已经没人把它和"改过 provider 名"联系起来。

### 15.4 什么时候**不**改

| 情形 | 处理 | 理由 |
|---|---|---|
| 多个声明归一后同形 | 不动 | 无法判断该绑哪个，猜错会把凭据接到另一通道 |
| 账户名完全命不中任何声明 | 不动 | 可能是插件换了 provider 列表，静默改写会抹掉使用者配置 |
| 模型没有 `plugin_provider` | 不动 | 那是"未绑定通道"的合法状态 |

### 15.5 前端：锁定条件换成"名字真的存在"

原下拉框的 `:disabled="Boolean(initialProvider)"` 是错的 —— 它只看"有没有传"，
不看"传进来的名字在本插件里成不成立"。改成：

```ts
const boundProviderValid = computed(() =>
  Boolean(props.initialProvider)
  && (state.value?.methods ?? []).some((m) => m.provider === props.initialProvider));
```

绑定的名字不成立时允许切换，并提示"多半是插件清单的 provider 名改过，
登录后服务端会把账户对齐到它"。这样即使后端对齐还没跑到，使用者也不会被卡死。

### 15.6 验证

- 账户对齐：旧名 → 规范名；凭据同步搬迁且 `refresh` / `accountId` 都在。
- 通道隔离：`minimax-code-global` 不会被对齐成 `minimax-code`。
- 不误改：完全命不中的名字保持原样。
- 变异验证：把 `canonicalProvider` 恒返回 null，前两条断言立刻变红。
- 真机：minimax 的两条账户 provider 已对齐，列表 `accounts=2`（国内 + 国际各一）。

---

## 16. 启用不建账号，通道由使用者选（D-43）

### 16.1 为什么"自动建两条"是错的

D-37 在启用时按声明的 provider 各建一条 default 账户：

```ts
const channels = isRuntime && summary.providers.length > 0
  ? summary.providers      // ← minimax 有两个：国内 + 国际
  : [null];
```

本意是让双通道插件的两条通道都能进选路（修的是"只认第一个 provider"的旧 bug）。
方向对，但做法是**替使用者选通道**：minimax 启用后立刻多出两条账号，
其中一条必然是他不用的 —— 还要手工删掉。

「账号是容器，登录挂在账号上」（D-41）的推论是：**容器由使用者创建**。
该用哪条通道、要建几个，只有他知道。

### 16.2 三段改动

| 位置 | 改法 |
|---|---|
| 启用 handler | 运行时插件只刷新**已有**账户（插件升级可能换 base_url），绝不 `createSupplier` |
| `ensurePluginAccounts` | 删掉"零账号按 provider 批量补齐"，只保留孤儿凭据补容器 |
| 响应 `nextAction` | 零账号时不再给 `login_required`，改给 `create_account` + `createAccountEndpoint` |

声明式插件（无 provider 概念、凭据来自本机文件）**保持原样** ——
它没有"选哪个通道"这个问题，自动建一条仍然是对的。

### 16.3 顺手修掉的隐藏 bug

原复用逻辑是：

```ts
const existing = suppliers.find((s) =>
  s.providerType === providerType
  && s.pluginProvider === channel
  && (s.pluginSlot ?? 'default') === 'default');   // ← 只认 default 槽位
```

而使用者新增账号的槽位是**随机 id**（D-37 的 `newSlot()`）。于是：

```text
用户建了 (minimax-code, e3d8fad7)
  ↓ 启用
existing 查不到（槽位不是 default）
  ↓
另建一条 (minimax-code, default)      ← 同一通道两条账号
```

一条他登录过，另一条永远"待登录"。现在运行时插件按 `pluginProvider` 匹配
已有账户（同通道可能刻意建多个），彻底不新建。

### 16.4 什么时候仍然自动补

只剩两条，都有"库里已有事实"作依据，不是猜测：

| 情形 | 依据 |
|---|---|
| 孤儿凭据补容器 | 已有 token 说明他确实登录过（D-41） |
| 账户改名对齐 | 库里已有账户，只是名字旧了（D-42） |

「零账号时按 provider 补齐」被删掉，因为它的依据只是"插件声明了这些通道"，
那不等于"使用者要用这些通道"。

### 16.5 前端

账号抽屉在零账号时**直接展开新增表单**：既然启用不再自动建号，
让他先在"空列表 + 一个新增按钮"前停一下，等于把刚省掉的一步还给他。

通道选择成为这一步的核心：多通道给下拉框并说明"想两个都用就建两个账号，
各选一条"；单通道也把通道名显示出来，让人知道这个账号绑的是哪一条。

### 16.6 验证

- 启用后 `accounts=0`，`nextAction='create_account'`，`note` 列出可选通道。
- 用户指定通道建一条 → 恰好 1 条，槽位是独立随机 id。
- 再启用一次：账户数不变、`accountPk` 不变（不接管用户建的账号）。
- 旧断言全部改写：不再有"启用会建账户"，改为"启用不建 + 用户建的那条可用"。
- 真机：`accounts=0` → 建一条国内通道 → `accounts=1` → `/auth/start` 返回真实设备码。

---

## 17. 账号改名（D-44）

### 17.1 为什么只有名称能改

插件账户有三处身份信息，它们的可编辑性**不同**：

| 字段 | 参与什么 | 可编辑 |
|---|---|---|
| `providerType`（`plugin:<id>`） | 归属哪个插件 | ✗ |
| `pluginProvider` | 登录通道，决定登录方式与选路 | ✗ |
| `pluginSlot` | 读哪一份凭据 | ✗ |
| `name` | **只给人看** | ✓ |

前三者任一被手改，账户与凭据就脱钩 —— D-42 那个「登录走完了还是待登录」
正是 `pluginProvider` 与清单不一致造成的。所以供应商页对插件账户整体只读
（D-38 `plugin_managed_readonly`）是对的。

但 `name` 不参与任何查找：选路靠 `accountPk`，凭据靠 `(pluginId, provider, slot)`。
它纯粹是标签。原先它只在创建时可填 → **写错就只能删号重建**，
而删号会连带删掉 Key、别名绑定和凭据。为一个错字付出这个代价不合理。

### 17.2 接口：只改传了的那个

`PATCH /plugins/:id/accounts/:accountPk` 同时接受 `status` 与 `name`：

```ts
const hasStatus = rawStatus !== undefined;
const hasName   = rawName   !== undefined;
if (!hasStatus && !hasName) → 400 'nothing to update'
if (hasName) {
  name = String(rawName).trim();
  if (name === '') → 400 'name must not be empty'
  if (name.length > 64) → 400
}
...
if (name !== undefined) await renameAccount(db, pk, name);
if (hasStatus)          await changeSupplierStatus(db, pk, { status });
```

三个刻意的选择：

- **没传的字段绝不覆盖**。旧调用方只传 `{ status }`，逐字兼容 ——
  如果实现成「name 缺省就写空串」，启用/停用会把名字清掉。
- **`trim()` 后判空**。纯空格与空串在列表里看起来一样，都是「一行没有标签」；
  这种行在多个账号并存时无法辨认。
- **什么都不传 → 400**。返回 200 会让前端以为改成功了，而库里什么都没动。

### 17.3 为什么单独写 `renameAccount`

没有复用 `patchSupplier` —— 它吃 `accountPatch`，字段里包括 `providerType` /
`openaiBaseUrl` 等；在插件账户上这些都是只读的。`renameAccount` 只传 `{ name }`，
让「能改什么」在类型层面就限死，而不是指望调用方自觉：

```ts
async function renameAccount(db: Database, accountPk: string, name: string): Promise<void> {
  const row = await updateAccount(db, accountPk, { name });
  if (!row) throw new Error(`account ${accountPk} vanished during rename`);
}
```

### 17.4 前端：名称本身就是触发点

不给「改名」加一个按钮：账号行里已经有登录（主）、停用、登出、删除四个按钮，
再加第五个会把主操作稀释掉。改为名称本身可点：

- 点击进入行内编辑，预填当前值并**自动全选**（改名最常见的是整条替换，
  全选后直接打字即可）
- 回车提交、Esc 取消、失焦不提交（避免误触把半截名字写进去）
- 同一时刻只允许一行处于编辑态 —— 多个输入框并存时「回车提交哪一个」会含糊

本地也做一次校验（空名 / 超 64），不是为了替代服务端，而是为了不让
「点了没反应」发生：本地就能给一句话，不必等一次往返。

改名成功后 `emit('changed')` + 重新拉列表：插件卡片上的账号概况（D-41 的
`accountCount` / `loggedInCount` 同源）也要跟着刷新，否则两处显示不同名字。

### 17.5 验证

- 改名后 `providerType` / `pluginProvider` / `pluginSlot` / `accountPk` 全不变，
  且凭据仍能按原 `(provider, slot)` 读到 —— 改名不该把账号挤下线。
- 两端空格被 trim；空串 / 纯空格 / `\t\n` 全部 400 且不留副作用。
- 65 字符 400、64 字符 200（与创建时同上限）。
- 非字符串（对象）400，不会写成 `[object Object]`。
- 空请求体 400；只传 `status` 时名称保留。
- 改别的插件下的 accountPk → 404。
- 供应商页 PATCH 仍 403 `plugin_managed_readonly` —— 改名不能从那条路绕过。
- 变异验证：忽略 `name`、去掉空名校验 → 3 条断言立刻变红。

---

## 18. 插件账户的模型目录（D-45）

### 18.1 症状：刷新全部失败，原因看起来是"上游不支持"

```text
POST /model-catalog/refresh
  plugin:autoclaw（已登录）   ok=false  http_error   upstream returned HTTP 404
  我的 MiniMax 国内号         ok=false  http_error   upstream returned HTTP 404
  summary: { total: 2, ok: 0, failed: 2 }
```

两个账户无一例外 404，很容易读成"这两家不提供 `/v1/models`"。实测确认：

```text
https://account.minimax.cn/v1/models        → 404
https://autoglm-api.autoglm.ai/v1/models    → 404
```

### 18.2 真因：那个 base_url 本来就是占位值

插件账户的 `openai_base_url` 是安装器写进去的：

```ts
// plugin-account-routes.ts
function baseUrlOf(manifest: PluginManifest): string {
  const host = manifest.permissions.allowedOutboundHosts[0];
  return host ? `https://${host}` : 'https://runtime-plugin.invalid';
}
```

`allowedOutboundHosts[0]` 是**出站白名单的第一个域名**（minimax 是
`account.minimax.cn`，登录站点），不是数据面地址。数据面地址由插件的
`auth.loader()` 在投递时给出，落不到 `accounts` 表里。

这个占位值必须存在 —— 候选展开要求 `base_url` 非空（D-31 的旧约束）。
但**它不适合拿来做 `/v1/models` 的基址**，而刷新逻辑先前一视同仁。

### 18.3 插件本来就有权威模型表

magpie 插件通过 `config({ provider })` 注册模型：

```js
await inst.config(cfg)
cfg.provider['minimax-code'].models
// { 'MiniMax-M3.1-Flash-Preview': {...}, 'MiniMax-M3': {...}, ... }  ← 8 个
```

这份表由插件作者维护，与该通道真正可用的模型一致 —— 比 `/v1/models`
更权威，因为订阅制通道通常**根本不开放**那个端点。

### 18.4 分流点：`providerType` 前缀，不是 base_url 长相

```ts
const isPluginAccount = full.providerType.startsWith('plugin:');
```

不用"`base_url` 是否像占位地址"去猜：

- 那是一次字符串匹配，插件换个域名（真有可能）就会静默退回 HTTP 路径；
- 症状还是 404，与修复前一模一样，等于这个 bug 会复发；
- `plugin:` 前缀是 D-38 只读守卫已经在用的判据，两处同口径。

### 18.5 为什么不调 `provider.models()` 钩子

插件实例上有 `provider.models(provider, { auth })`，它内部会拿 access token
去请求上游的私有端点（minimax 是 `/mavis/api/v1/models`）。调它等于在
**目录刷新**这条路径上引入一次带凭据的外部请求：

- NFR-19 明令目录拉取不得进入推理热路径；
- 它需要有效凭据，而"还没登录"的账户正是最需要看到模型清单的时候；
- 它可能因为 token 过期抛 `SignInExpired`，把"刷新目录"变成"必须先登录"。

静态清单已经回答了本功能要回答的问题：**这个账户能用哪些模型。**
"上游此刻是否新增了一个模型"是 Q-16 的自动刷新周期该管的，不是手动刷新。

### 18.6 空清单必须明确失败，不能当成"模型全下线"

```ts
if (usePluginModels && pluginIds.length === 0) {
  → errorCode: 'plugin_models_unavailable'，记 failed 的 sync_run，**不动目录**
}
```

若把空清单喂进 `mergeCatalog`，它会把所有既有行标成 `unavailable` ——
使用者看到"我的模型突然全没了"，而真实原因是这个插件的 `config()`
没注册 `models`。这与 D-33 的 `enabled: true` 是同一类谎报。

### 18.7 三种失败各自的含义

| errorCode | 含义 | 使用者该做什么 |
|---|---|---|
| `plugin_not_loaded` | 插件装了但代码没进进程 | 去插件页启用（D-38 会就地加载） |
| `plugin_models_unavailable` | 取不到模型表（provider 未绑定 / `config()` 没注册） | 查插件清单与账号绑定的通道 |
| `http_error`（404） | 普通账户的 `/v1/models` 真的不可用 | 查该供应商是否提供目录端点 |

三者分开的意义：修复前它们全是 `http_error`，使用者只会去查网络和密钥。

### 18.8 验证

- 纯函数层：按 provider 取模型、不混入另一通道、`config()` 抛异常回空数组。
- 真机：minimax 8 个、autoclaw 4 个，`summary 2/2 ok`，可绑定列表 8 条。
- 失败路径：provider 不在清单里 / 未绑定 provider / 插件未启用，各自给出
  不同的 errorCode；已刷过的账户在取不到清单时**保持 active**。
- 普通供应商账户仍走 `/v1/models`（断言 calledUrl），不被顺手改坏。
- 变异验证：把 `isPluginAccount` 恒置 false → 7 条变红，且失败用例耗时 5 s
  （正是真的发出了 HTTP 请求），坐实了原故障形态。

---

## 19. 账号级动作：查额度与签到（D-46）

### 19.1 三个插件都会，网关一个都没接

```text
plugins/runtime/minimax/index.mjs:1158   async usage(getAuth)
plugins/runtime/minimax/index.mjs:1204   async checkin(getAuth)
plugins/runtime/autoclaw/index.mjs:1473  async usage(getAuth)
plugins/runtime/autoclaw/index.mjs:1582  async checkin(getAuth)
plugins/runtime/workbuddy/index.mjs:4170 async usage(getAuth)
plugins/runtime/workbuddy/index.mjs:3934 async checkin(getAuth)
```

而 `packages/` 下搜 `checkin` —— **零命中**。插件作者把钩子准备好了，
宿主没有调用。这与 D-45（模型目录）是同一类缺口：能力在，入口不在。

### 19.2 为什么先做额度、且只做手动签到

| 动作 | 状态副作用 | 需要调度器 | 风险 |
|---|---|---|---|
| `usage` | 只读（少数插件顺带补签，默认关） | ✗ | 无 |
| `checkin` 手动 | 改上游状态（领当日积分） | ✗ | 低（等同 magpie 的 "Check in now"） |
| `checkin` 定时 | 同上，且无人值守 | ✓ | 中 |

第三行是分界线。项目此前**没有任何后台定时任务** ——
`catalog-routes.ts` 里唯一相关的一句是注释："需要定时就用系统 cron 调这个端点"。
加一个调度器要同时解决：多实例重复执行、失败重试、进程重启后补跑。
而更实际的顾虑是 token 轮换：autoclaw 源码自己写着

> 不为签到去花 refresh token（一次换一次，每次消耗都多一分
> 「轮换后写回失败 → 次日静默毁号」的风险）

无人值守地跑，这个风险比手点一次高一个数量级。所以 D-46 只做到手动。

### 19.3 凭据怎么传

与投递同一套，但**不复用** `preparePluginDispatch` —— 那个会顺带
`prepareRuntimeDispatcher` 造 fetch，而查额度不需要 fetch：

```ts
const cred = await store.get(pluginId, provider);       // 按 (plugin, provider, slot)
let auth = toRuntimeAuth(cred);                          // type 必须是 'oauth'
if (expires - now() < 60_000) {
  auth = await refreshRuntimeAuth(...);
  await store.save(...);                                 // ← 先落库，再调钩子
}
raw = await hook.call(instance.auth, async () => auth);
```

`store` 由 `credentialStoreOf(db, slot)` 在**工厂处**绑死 slot（D-37），
所以调用点不需要知道槽位这个概念。整个调用还包在
`pluginSlotContext.run(slot, ...)` 里，让插件内部的 `client.auth.set`
回写落到同一个槽位。

### 19.4 五种失败必须分开报

修复前它们是同一种东西（"查不到"）。分开之后下一步动作完全不同：

| kind | 含义 | 下一步 |
|---|---|---|
| `unsupported` | 插件没实现该钩子 | 换别的方式看，或接受这个插件不支持 |
| `not_logged_in` | 没有凭据 / 不是 oauth | 去登录 |
| `refresh_failed` | 过期且续不上 | 重新登录（拿过期 token 撞上游只会 401 → 熔断冻结一小时） |
| `plugin_not_loaded` | 代码没进进程（409） | 去插件页启用 |
| `hook_failed` | 钩子 throw 或返回 `{error}` | 看插件原文（原样保留，不改成"操作失败"） |

`hook_failed` 的 message **只取 `message` 字段并截断 300 字**：
上游 401 的响应体常回显 token 片段，整个错误对象序列化出去就泄漏了。

### 19.5 签到必须 POST，且不自动重试

**必须 POST**：它会改上游状态且一天一次。GET 会被浏览器预取、
链接预览、刷新页面意外触发 —— 误触发一次就没了。测试里有一条
`GET .../checkin → 404` 守着这条。

**不自动重试**：失败可能发生在"上游已受理、响应丢了"之后。
重试会得到"今日已签"，而使用者看到的是"签到失败"—— 比不重试更糟。
点一次，看结果，由人决定要不要再点。

### 19.6 `outcome` 不能预先假定值域（本轮踩的坑）

我最初按 magpie 文档写了映射：`claimed` / `already` / `ineligible` / `failed`。
真机一跑，autoclaw 返回的是：

```json
{ "ok": true, "outcome": "done", "data": { "outcome": "done", "credit": 200 } }
```

`done` 落进 fallback 变成泛泛的"已签到"，但两者是不同的事：

| outcome | 含义 | credit 是什么 |
|---|---|---|
| `claimed` | 刚刚领到 | **本次**所得 |
| `done` | 今天早就签过 | 当日已得，**不是**本次 |
| `inactive` | 当天还没开始 | — |
| `ineligible` | 这个账号不参与 | — |
| `failed` | 失败 | — |

把 `done` 说成 `claimed` 会让使用者以为积分又到账一次。所以：
**服务端原样回报 `outcome`，不做归一化**（归一化会让前端失去区分能力），
由前端按实测值域给文案。这条现在有测试钉住。

### 19.7 额度渲染：认识就画好，不认识就原样列

三家额度模型完全不同：

```text
minimax   { plan, until, balance, windows: [{name, used, total}] }
autoclaw  { balance: "6,337 积分", windows: [
            {name:"每日签到", display:"今日已签 ✓ +200", aside:true},
            {name:"积分余额", balance:6337, unit:"积分"},
            {name:"活动积分", display:"剩 5,000（每周限时激励）…", aside:true} ] }
```

套统一类型只能做有损映射，而丢掉的恰是细节（比如"今日已签 ✓"这一行）。
所以：认识 `plan` / `balance` / `windows` / `user` 就画得好，
其余顶层字段原样列 key-value；窗口有 `used`/`total` 画进度条，
没有就把 `display` 或 `balance + unit` 直接显示。**任何插件都能显示，
哪怕我们没见过它。**

`aside: true` 的窗口（签到状态、活动积分）用弱化色 —— 它们是附属信息，
不该抢配额条的注意力。

### 19.8 验证

- 凭据真传进钩子：两个账号各拿各的（`user` 字段来自 `auth.accountId`，串号会暴露）。
- 续期：剩余寿命 < 60s 时触发，新 token **已落库**（断言库里变成了 `access-token-renewed`）。
- 整个响应体序列化后**不含** access/refresh token。
- 五种失败各自可区分；`GET /checkin` → 404。
- 真机：autoclaw 余额 **6,337 积分**、今日已签 ✓ +200、活动积分剩 5,000；
  签到返回 `outcome=done`；签完重查额度数据一致。
- 变异验证：把 `getAuth` 改成返回 `undefined` → 3 条变红。

---

## 20. 抽屉层级：为什么"点登录没反应"（D-47）

### 20.1 现象与排查顺序

在账号抽屉里点「登录这个账号」，界面毫无变化。排查按"从外到内"走：

| 检查项 | 结果 |
|---|---|
| 事件有没有绑上 | ✓ 编译产物里有 `onClick: ($event) => $setup.loginTarget = a` |
| `v-if="loginTarget"` 会不会不成立 | ✓ 赋值后成立 |
| 后端 `/plugins/:id/auth` | ✓ 返回两个 provider、各 1 个 oauth 方式 |
| 后端 `/auth/start` | ✓ 真机返回设备授权 `user_code=LUQD-S4A5` |
| 前端是否最新 | ✓ dev server 提供的就是新代码 |

事件链、数据、后端都正常，那问题只可能在**渲染结果**上。

### 20.2 真因：层叠上下文把子元素锁在父级里面

```html
<!-- 修复前 -->
<div class="overlay">              <!-- position:fixed; z-index:40 -->
  <aside class="drawer">…账号列表…</aside>
  <PluginLoginDrawer />            <!-- 内部根是 .overlay; z-index:150 -->
</div>
```

`z-index` **不是全局排序**。一个元素一旦建立层叠上下文
（`position: fixed/absolute` + 非 `auto` 的 `z-index` 就会建立），
它的所有子孙都只在这个上下文**内部**比较层级。

所以登录抽屉的 `150` 与账号遮罩的 `40` 根本不在同一层比较 ——
`150` 是"父级内部的 150"，而对外的整体层级仍是父级的 `40`。
整片被盖住，视觉上什么都没发生。

### 20.3 第二层问题：scoped CSS 会命中子组件的根元素

两个组件的样式里都有裸 `.overlay` 与 `.drawer`：

```css
/* PluginAccountList */
.overlay { position: fixed; inset: 0; z-index: 40; }
.drawer  { position: fixed; width: min(620px, 100%); }

/* PluginLoginDrawer */
.overlay { position: fixed; inset: 0; z-index: 150; }
.drawer  { position: fixed; width: min(560px, 100%); }
```

`scoped` 的语义是"这段样式只作用于当前组件的模板"，但**已挂载的子组件
根元素同时带父组件的 `data-v-*` 标记**。于是两组规则互相命中，
宽度（620 vs 560）与层级（40 vs 150）在悄悄污染。

这类冲突极难排查：代码看起来完全正常，只有层叠顺序在改变行为。

### 20.4 修法

**结构上**：抽屉改同级。

```html
<div class="acct-overlay">…账号列表…</div>
<PluginLoginDrawer v-if="loginTarget" />   <!-- 同级 -->
```

**命名上**：各自加前缀，让两组规则彻底不相交。

| 组件 | 根遮罩 | 面板 | 内部结构 |
|---|---|---|---|
| 账号抽屉 | `.acct-overlay` | `.drawer` | `.drawer__*` |
| 登录抽屉 | `.login-overlay` | `.login-drawer` | `.login-drawer__*` |

前缀后仍保留 `.drawer` / `.drawer__*` 在账号抽屉里 —— 它不再有同名兄弟，
就不必跟着改。关键是**两个组件的类名集合不重叠**。

### 20.5 静态检查

`check:traps` 新增一条：`PluginLoginDrawer` 不能出现在根 overlay 的
闭合标签之前。判据是它在模板里出现的位置是否早于最后一个 `</div>`。

这条能静态判定，因为"同级还是嵌套"完全体现在模板结构上，不必靠跑浏览器。
变异验证：把登录抽屉挪回嵌套位置，检查立刻变红并给出
"点登录看起来没反应"的原因说明。

### 20.6 教训

`position: fixed` 常被当成"相对视口定位，所以放哪都行"。它确实相对视口，
但 **`z-index` 的比较范围由最近的层叠上下文决定** ——
嵌套会把 `z-index` 变成"局部的"。叠加抽屉（账号 → 登录、列表 → 详情）
都必须同级摆放。
