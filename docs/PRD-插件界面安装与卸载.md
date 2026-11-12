# PRD · 插件界面安装与卸载（增量）

| 项 | 内容 |
|---|---|
| 语言 / 技术栈 | 简体中文；Vite + Vue 3 + Fastify 5 + Drizzle（沿用现有） |
| Project Name | `airouter_plugin_ui_install` |
| 文档性质 | **增量需求**，不重写 FR-23/24/25，只补「安装 / 卸载」两个缺口 |
| 原始需求复述 | 插件管理页现在只能启用/停用/登录，装插件要走命令行 `pnpm plugin:install`，卸载要手工删目录 + 改 `RUNTIME_PLUGINS` + 重启。要在界面上完成安装与卸载，并把加载授权从环境变量迁到数据库。 |

> **D-36 修订（2026-11-12，需求方纠正）**：初版把「界面安装」实现成了**浏览器上传 `.mjs`**。需求方指出这偏了：「不应该读取喜鹊的配置，然后选择安装吗」。核查后确认 magpie 的插件页是**在线目录（Discover）**：列表来自社区仓 `registry.json` / npm / GitHub topic，点一下安装。需求方在四种来源里明确选了「**magpie 的在线插件市场**」。因此本文 §5.2 的「选择文件」被 §7 的「从目录选择」取代；上传降为兜底入口。**其余决策（DB 授权、卸载语义、两阶段 preview/commit）不变**。D-36 显式放开 D-11 的「不从网络下载安装包」，护栏见 §7.3。

**已冻结的三项决策**：① 来源 = ~~浏览器选择文件上传单文件 `.mjs`~~ → **在线插件市场选择安装**（D-36 修订，上传保留为兜底）；② 授权从 `RUNTIME_PLUGINS` 迁到 `plugin_registry` 表；③ 卸载 = 删文件 + 停账户（`disabled`，**保留**账户与别名绑定）。

**本版不做**：热加载/热替换插件代码（见 §3）；**任意 URL 下载安装**（只允许 §7.3 的固定源）；多文件或含 `node_modules` 的包；声明式插件的界面安装（需表单化 `subscription`）；插件沙箱/`vm` 隔离（D-30 已裁决为「同权限 + 知情同意」）；**界面内重启服务**（重启会丢掉在途流式请求，且 dev/prod 启动方式不同，网关不自杀）。

---

## 1. 产品目标

1. **装插件不必离开浏览器，也不必再改配置文件。** 上传 → 预检 → 确认落盘，全在页面上完成；重启后插件自动加载，`RUNTIME_PLUGINS` 不再是必需品。
2. **永远不谎报「已生效」。** 界面上任何位置不得出现「安装成功即可用」的暗示。安装只产出「已安装」，代码加载必须如实标注为「待重启」，与 D-33 已确立的 `enabled` / `acknowledged` 双字段口径一致。
3. **让「我同意跑这段代码」发生在看过它之后，而不是上传时。** 安装（落盘）与启用（授权执行）保持两步，把 `acknowledgedCode` 这道闸门留给已落盘、哈希已固定的那份代码。

---

## 2. 用户故事

1. 作为一个拿到了 magpie 插件 `.mjs` 的使用者，我想把它拖进页面就装好，**以便**我不用记 `pnpm plugin:install` 的参数、也不用手算 sha256。
2. 作为一个要把第三方代码放进网关进程的人，我想在点「确认安装」前看到它连哪些域名、导出哪几个 provider、文件多大，**以便**我判断这段代码值不值得信任。
3. 作为一个刚装完插件的人，我想明确知道「现在还不能用，需要重启」，并且重启后确实会自动生效，**以便**我不在页面间反复刷新（D-33 的原始痛点）。
4. 作为一个要升级插件的人，我想用同 id 重新上传覆盖，**以便**我把旧版本换掉；同时我必须被明确告知「这次覆盖等于撤销了之前的执行授权」。
5. 作为一个不想用某个插件的人，我想从界面把它卸载，**以便**代码目录被清掉、它不再出现在选路里，而我不想因此丢掉我配好的别名绑定。
6. 作为一个排查问题的人，我想看到「界面已停用但代码还在内存里」这类冲突状态，**以便**我知道还得重启一次才算真的撤销。

---

## 3. 核心设计：安装 ≠ 生效

插件代码进进程只有一条路：**启动时 `import()`**。这是已确立的取舍（`runtime-registry.ts` 头注释），本版不推翻。因此状态必须拆成**正交的四维**，而不是一个 `enabled` 布尔。

| 维度 | 取值 | 事实来源 |
|---|---|---|
| 磁盘 | `absent` / `present` | `plugins/runtime/<id>/manifest.json` 是否存在 |
| 授权 | `none` / `acknowledged` | `plugin_registry.enabled` + `enabled_at` |
| 进程 | `not_loaded` / `loaded` / `load_failed` | `runtimeRegistry.get(id).plugin` |
| 凭据 | `none` / `present` | `plugin_credentials` 摘要（不含 token） |

### 3.1 列表标签映射（前端唯一显示口径）

| 标签 | 判定 | 主操作 | 色调 |
|---|---|---|---|
| `已安装 · 未启用` | present + none + not_loaded | 启用 | 灰 |
| `已启用 · 待重启` | present + acknowledged + not_loaded | 查看重启指引 | **警告黄** |
| `运行中 · 未登录` | present + acknowledged + loaded + 无凭据 | 登录 | 绿 |
| `可用` | present + acknowledged + loaded + 有凭据 | 登录 / 凭据 / 卸载 | 绿 |
| `加载失败` | load_failed（任一维度） | 查看原因（展示 `loadError` 原文） | 红 |
| `已停止 · 代码驻留` | present + none + loaded | 卸载 / 重启提示 | **警告黄** |

最后一行是本次**必须新增**的状态：点「停用」后 DB 已 `enabled=false`，但代码还在内存里。今天页面只说"已停用"，属谎报——撤销执行权限需要重启。

### 3.2 文案铁律（实现时的验收口径）

- ✅ 允许："已安装，**重启后生效**"；"重启后自动加载，无需修改配置文件"。
- ❌ 禁止："安装成功"（不带后半句）、"已生效"、"已启用"（当进程维度为 `not_loaded` 时）、"点击即可使用"。
- `requiresRestart: true` 时**不得**自动打开登录面板（那必然 404，会把「代码没加载」误诊成「登录坏了」——D-33 已踩过一次）。
- 不承诺"界面能帮你重启"。只给动作说明 + 可复制的启动命令。

### 3.3 授权源优先级（数据库 vs 环境变量）

`plugin_registry.enabled` 是**权威**；`RUNTIME_PLUGINS` 降级为「一次性导入源 + 兼容层」。启动时按下列顺序求解 `enabledIds`：

| 情形 | 采纳 | 附加动作 |
|---|---|---|
| DB 有记录 `enabled=true` | 加载 | — |
| DB 有记录 `enabled=false`，env 也列了 | **不加载（DB 覆盖）** | 启动 warn：`RUNTIME_PLUGINS` 仍列 `<id>` 但已被界面停用，建议移除 |
| DB 无记录，env 列了 | 加载 | **回填** DB 一行（`enabled=true`，`enabled_at=now`），使下次 DB 权威 |
| DB 无记录，env 未列 | 不加载 | — |

**关键**：绝不能做成"并集"。并集下"界面停用 + env 残留 → 重启又活了"，等于撤销是假的，而使用者以为已经撤销了执行权限。这条是本需求里**唯一一处安全语义**，必须按 DB 覆盖实现。

---

## 4. 需求池 · P0（Must have）

| # | 需求 | 验收标准 |
|---|---|---|
| REQ-01 | **安装 = 无状态两阶段**：`preview`（静态扫描，不落盘）→ `commit`（落盘） | preview 调用后 `plugins/runtime/` 目录内容与 mtime 均不变；base64 内容由前端持有并在 commit 时再传一次，服务端**重算哈希**并与 commit 请求声明的 preview 哈希比对，不一致则 400 且不写盘 |
| REQ-02 | **静态扫描绝不 import 插件代码** | 复用 `scripts/plugin-install.ts` 的分析逻辑（导出名反推 provider / `providerId` 字面量优先 / URL 扫域名 / 回环与 CDN 排除）；`preview` 路径下对被测代码加断言：进程内不存在该模块的 require cache 命中 |
| REQ-03 | **体积与类型硬约束** | 上限 **1 MiB（1,048,576 B）**，超限 400 且 message 明确"不截断、请自行精简"；非 `.mjs` 400；0 字节 400；上限同时是安全约束（1 MiB 单文件 ESM 已远超真实插件，实测 AutoClaw 109 KB） |
| REQ-04 | **id 校验与推断** | 默认取上传文件名去扩展名；`/^[a-z0-9][a-z0-9._-]*$/` 之外拒绝；保留名 `runtime`、`README` 拒绝；允许用户在预览页改 id，改动后重新校验 |
| REQ-05 | **provider 推断失败即阻断** | 扫描不到任何 provider → 不允许 commit，错误文案指到真因：「未找到 `XxxAuthPlugin` 导出，这不是一个 magpie 插件，或导出名不符合惯例」，并列出实际扫到的导出名 |
| REQ-06 | **落盘格式固定** | 落盘为 `plugins/runtime/<id>/index.mjs` + `manifest.json`；`manifest.runtime.entry` 恒为 `index.mjs`（**不沿用用户上传的文件名**：下载文件名常含空格/中文/括号，而 `entry` 要参与闸门①的路径校验）；原始文件名写入响应体供追溯 |
| REQ-07 | **确认安装的知情内容** | 预览页必须展示：插件 id、字节数、完整 sha256、推断出的 provider 列表、出站域名列表、扫描警告（无域名 / 无 provider / CDN 已排除）、以及"这段代码将与网关**同权限**运行，域名白名单只能约束它声明的部分，管不住它自己发起的请求"；须勾选一次确认才能点「确认安装」 |
| REQ-08 | **覆盖 = 撤销授权** | 同 id 已存在时预览页标红「已存在」并并列显示新旧 sha256；commit 需显式 `overwrite: true`；落盘后 DB 该行 `enabled` **强制置 false**、`enabled_at` 置 null，响应 `revoked: true`；若该插件当前 `loaded`，额外返回 `codeStillLoaded: true` 并提示"内存中仍是旧版代码，重启后才是新代码" |
| REQ-09 | **安装后状态如实呈现** | commit 成功返回 `{ id, sha256, requiresRestart: true, nextAction: 'enable' }`；列表该插件显示 `已安装 · 未启用`，主按钮为「启用」；**不自动跳转登录、不自动跳转启用抽屉** |
| REQ-10 | **授权源迁库** | 启动加载的 `enabledIds` 按 §3.3 求解；env 回填后 `RUNTIME_PLUGINS` 变为可删（文档同步说明"可留可删，以界面为准"）；`plugin_registry` 行写入 `plugin_id`/`version`/`permissions`/`enabled`/`fingerprint`（清单 sha256 前 16 位）/`enabled_at` |
| REQ-11 | **启用写库** | 现有 `POST /plugins/:id/enable` 在通过 `acknowledgedCode` 校验后 upsert `plugin_registry.enabled=true`；返回仍保留 D-33 的 `enabled`（代码是否在进程）/ `acknowledged` / `requiresRestart` / `requiredEnv` 四字段口径，其中 `requiredEnv` 改为「可选」措辞 |
| REQ-12 | **全局待重启横幅** | 存在任一 `acknowledged + not_loaded` 的运行时插件时，插件页顶部显示警告横幅：「N 个插件变更待重启生效」，含说明与可复制的启动命令；该集合为空时横幅消失 |
| REQ-13 | **卸载：主体动作** | 删除 `plugins/runtime/<id>/` 整目录（递归）；DB 该插件账户 `status='disabled'`（**不删账户**）；`alias_bindings` 行数前后**不变**；`plugin_credentials` 中该插件全部 provider 行被删除；`plugin_registry` 该行被删除；写入一条 `operation_traces`（`action='plugin.uninstall'`, `target=<id>`） |
| REQ-14 | **卸载：如实告知代码驻留** | 卸载已 `loaded` 的插件不得 500、不得 crash；响应 `codeStillLoaded: true` + `requiresRestart: true`；该插件在列表改为 `已停止 · 代码驻留`（不消失，否则使用者会以为已经彻底清掉了） |
| REQ-15 | **卸载二次确认文案** | 确认框必须逐条列出四个后果：① 删除目录 `plugins/runtime/<id>/`（不可撤销）；② 账户停用但保留，别名绑定保留（路由时跳过）；③ **已登录凭据会被删除，重装后需重新登录**；④ 若代码在内存中，需重启才完全撤销。`loaded` 时额外要求勾选确认④；按钮用 danger 色 |
| REQ-16 | **JSON 传输，不用 multipart** | 上传体为 `{ filename, contentBase64 }`，`Content-Type: application/json`。理由：本机边界（ADR-014）要求**所有管理面写操作**携带 `X-Airouter-Local: 1` 与 `application/json`，`multipart/form-data` 会被 403 拦下。实现方若改用 multipart 必须同时改边界策略——本版不做 |

### P1（Should have）

| # | 需求 | 验收标准 |
|---|---|---|
| REQ-17 | 推断失败时允许**手工填 provider** | 预览页 provider 为可编辑输入框（逗号分隔）；填了才允许 commit；服务端仍需满足 `providers.min(1)` |
| REQ-18 | 覆盖时**域名差异高亮** | 新旧域名集合不一致时逐条标出「新增 / 消失」并加重提示（域名变化是最该警醒的信号，比哈希变化更需要人看一眼） |
| REQ-19 | 安装可填 `version` | 默认 `1.0.0`；不做自动递增（自动改版本号是伪造事实） |
| REQ-20 | 列表按状态筛选 + 状态计数 | 支持按 §3.1 标签筛选；页头显示「运行中 N / 待重启 M」 |
| REQ-21 | 启动时校验 `fingerprint` | DB 存的清单指纹与磁盘清单不一致时 warn，并在卡片上提示「清单被外部修改过」 |
| REQ-22 | 异常路径的错误码与文案 | 磁盘写入失败（EACCES/ENOSPC）→ 500 + 明确 message；目录已存在但清单损坏 → 允许以覆盖方式修复；`plugin_registry` 写入失败 → **回滚已落盘文件**（不留"文件在、库没有"的半装状态） |

### P2（Nice to have）

| # | 需求 | 说明 |
|---|---|---|
| REQ-23~25 | 最近一次安装结果卡片 / 安装历史（id·时间·结果）/ 拖拽上传 | 卡片与现有「最近一次启用」同构；历史复用 `operation_traces` 不建新表；拖拽与文件选择同一 code path，纯交互糖 |

### 接口契约（供架构评审）

| 方法 / 路径 | 入参要点 | 返回要点 |
|---|---|---|
| `POST .../plugins/install/preview` | `{ filename, contentBase64 }` | `{ id, bytes, sha256, providers, hosts, cdnHosts, exportedNames, warnings[], exists, existingSha256?, existingHosts? }` |
| `POST .../plugins/install` | `{ filename, contentBase64, id, sha256, providers?, version?, overwrite? }` | `{ id, sha256, requiresRestart: true, nextAction: 'enable', revoked?, codeStillLoaded? }` |
| `DELETE .../plugins/:id` | 无体（账户恒保留） | `{ id, removed: true, accountDisabled, credentialsCleared, bindingsKept, codeStillLoaded, requiresRestart }` |

均不得返回插件代码内容；错误体沿用 `errorBody`。

---

## 5. UI 设计稿

### 5.1 插件页（有变更待重启时）

```
插件管理                                    [刷新] [ + 安装插件 ]

+----------------------------------------------------------------+
| ! 2 个插件变更待重启生效                                        |
|   已授权但代码未加载，现在登录会失败。重启后自动加载，无需改配置。 |
|   > pnpm dev:local                              [复制命令]      |
+----------------------------------------------------------------+

+--------------------------------+  +-----------------------------+
| autoclaw            [运行时]   |  | my-plugin         [运行时]  |
| [已启用 · 待重启]              |  | [运行中 · 未登录]           |
| Provider  autoclaw, autoclaw-cn|  | Provider  workbuddy-ai      |
| 出站域名  autoglm-api...       |  | 出站域名  api.workbuddy.ai  |
| 入口哈希  c3ca1c375190bb80...  |  | 入口哈希  7f21ab09ce44...   |
| [启用未完成]  [卸载]           |  | [登录 / 凭据]  [停用] [卸载]|
+--------------------------------+  +-----------------------------+
```

### 5.2 安装抽屉 · 第 1 步（选择文件）

```
+--------------------------------------------------+
| 安装插件                                     [x]  |
| 只支持单文件 .mjs（magpie 插件），不支持从 URL 下载 |
|   把 .mjs 拖到这里，或 [选择文件]   上限 1 MiB     |
|   已选：workbuddy-1.0.3.mjs（87.4 KB）           |
+--------------------------------------------------+
|                              [取消] [预检 ->]    |
+--------------------------------------------------+
```

### 5.3 安装抽屉 · 第 2 步（预检结果，覆盖态）

```
+--------------------------------------------------+
| 安装插件 · 预检                              [x]  |
+--------------------------------------------------+
|  +----------------------------------------------+ |
|  | ! 这段代码将与网关**同权限**运行。它能读        | |
|  |   process.env、能自己 fetch 任意地址。域名白名单 | |
|  |   只约束它声明的部分，管不住它自己发起的请求。   | |
|  +----------------------------------------------+ |
|  插件 id     [ my-plugin            ] (可改)      |
|  版本        [ 1.0.0                ]            |
|  文件        workbuddy-1.0.3.mjs · 87.4 KB        |
|     -> 落盘为 index.mjs                          |
|  sha256      7f21ab09ce44a8e1c0d9...（完整）      |
|  导出名      WorkbuddyAiAuthPlugin               |
|  Provider    [ workbuddy-ai         ] (可纠正)    |
|  出站域名    api.workbuddy.ai / auth.workbuddy.ai |
|  CDN（排除） cdn.jsdelivr.net                     |
|  +----------------------------------------------+ |
|  | ! 已存在同名插件 my-plugin                    | |
|  |   旧 sha256  c3ca1c375190bb80...  (旧域名 ...) | |
|  |   新 sha256  7f21ab09ce44a8e1...  (新增域名…) | |
|  |   覆盖后原有执行授权会被撤销，需要重新启用；    | |
|  |   且需重启才换成新代码。                      | |
|  +----------------------------------------------+ |
|  [ ] 我已看过上面的域名与 provider，同意安装这段   |
|      会在网关进程里执行的代码                     |
+--------------------------------------------------+
|              [取消]  [确认覆盖安装] (禁用直到勾选) |
+--------------------------------------------------+
```

### 5.4 安装完成态（不跳转、不谎报）

```
+--------------------------------------------------+
| ✓ 已安装 my-plugin                               |
|   落盘  plugins/runtime/my-plugin/index.mjs      |
|   哈希  7f21ab09ce44a8e1...（已钉死）            |
|                                                  |
|   ! 现在还不能用。代码只有在服务重启后才会加载。   |
|     重启后自动生效，无需修改 RUNTIME_PLUGINS。     |
|                                                  |
|   下一步：① 重启服务  ② 本页「启用」  ③ 登录      |
|                          [回到列表] [去启用 ->]   |
+--------------------------------------------------+
```

### 5.5 卸载确认框

```
+--------------------------------------------------+
| 卸载 my-plugin？                          [危险色] |
+--------------------------------------------------+
| 这会：                                            |
|  1. 删除目录 plugins/runtime/my-plugin/（不可撤销）|
|  2. 停用它的账户，别名绑定保留（路由时跳过）       |
|  3. 删除已登录凭据 —— 重装后需要重新登录           |
|                                                  |
| +----------------------------------------------+  |
| | ! 该插件代码仍在内存中运行。账户已停用，不会再  |  |
| |   被选路，但执行权限要重启后才真正撤销。       |  |
| |   [ ] 我知道需要重启才能完全撤销               |  |
| +----------------------------------------------+  |
+--------------------------------------------------+
|                      [取消]  [卸载] (禁用直到勾选)|
+--------------------------------------------------+
```

---

## 6. 待确认问题

| # | 问题 | 我的倾向（请确认或推翻） |
|---|---|---|
| Q-1 | 落盘文件名固定为 `index.mjs`，与 CLI 保留原名的行为不一致 | 倾向固定（理由见 REQ-06），并同步修订 `plugins/README.md` 与 CLI 说明；若要求一致，则 CLI 也要改成固定名 |
| Q-2 | 卸载后 `plugin_registry` 行是删除还是保留 `enabled=false` | 倾向**删除**（行表示"当前已安装且被授权"，目录没了留行会让启动路径出现"库里有、磁盘没有"的鬼状态），审计痕迹改放 `operation_traces` |
| Q-3 | 卸载是否删除 `plugin_credentials` | 倾向**删除**（插件代码没了无法续期，留着 token 是纯风险面、零用途）；代价是重装要重新登录，已写进确认文案 |
| Q-4 | `RUNTIME_PLUGINS` 是否彻底移除 | 倾向**保留但降级**（兼容已配好的用户），回填后即可删除；不保留会导致现有 autoclaw 用户在升级后静默失联 |
| Q-5 | 1 MiB 上限是否够 | 按实测 AutoClaw 109 KB 留 10× 余量；若后续遇到更大插件，提到 4 MiB 也不会撞 body limit（64 MiB） |
| Q-6 | 预检需要前端持有 base64 内容并二次提交，是否接受 | 倾向接受（无服务端临时文件，少一个可写路径攻击面，本机传输无感）；若不接受，需引入临时目录 + 生命周期清理，成本与风险都更高 |
| Q-7 | 安装后「去启用」是否需要再确认一次（等于两次知情） | 倾向保留两步但**内容不重复**：安装页讲「文件身份」（哈希/体积/域名/provider），启用页讲「权限后果」（同权限/白名单局限/需登录），措辞各自收窄 |

---

## 7. 增量 · 在线插件市场（D-36 / REQ-26 ~ REQ-32）

### 7.1 需求来源与事实核查

需求方对「上传」的纠正：「不应该读取喜鹊的配置，然后选择安装吗」。核查本机两份仓库克隆后的事实：

| 查到的东西 | 实际是什么 |
|---|---|
| magpie 主仓 `internal/gui/assets/plugins.js` | Plugins 页 **Discover 市场**：列表来自社区仓 `registry.json`、npm、GitHub topic；安装走 `magpie plugin add <name>`（需要 Bun） |
| `internal/plugin/market.go:44` | 目录 URL 固定为 `https://raw.githubusercontent.com/magpie-community/plugins/main/registry.json`，且 magpie **自己内置了一份副本**应对 GitHub 不可读 |
| magpie 的 `plugins.json` | 只是**已安装列表 + options**，不是可安装目录 |
| `magpie-community/plugins` 的 `registry.json` | 线上 117 条，字段 `package` / `name` / `kind` / `providers` / `summary.{en,zh}` / `community`；其中 44 条是 `@magpie-community` 的 provider 类 |
| 社区包 `package.json` | `exports` 指向 `opencode2.mjs`（OpenCode 适配层，导出 `setup`）；但 `index.mjs` 导出 `XxxAuthPlugin` 且带 `auth.loader(getAuth)` —— **与 AIRouter 运行时契约完全一致，不需要 Bun、不需要适配层** |

> 当前仓库里的 `plugins/runtime/autoclaw/index.mjs`（109,104 B）本就是社区 `index.mjs` 的一个版本，这条不是推测：两者导出结构与 `auth.loader` 位置逐行对应。

**需求方在四种来源里选择「magpie 的在线插件市场」**，等于显式放开 D-11「不从网络下载安装包」。这不是把安全等级降低，而是把「人自己找文件」换成「服务端从固定源取文件」，四道闸门原样保留。

### 7.2 新增需求

| # | 需求 | 验收标准 |
|---|---|---|
| REQ-26 | 安装抽屉第 1 步为**市场列表**（默认），上传降为次要 Tab | 打开抽屉即加载目录；列表显示名称、中文摘要、包名、provider、已安装标记；支持搜索与「只看未安装」 |
| REQ-27 | 目录来自固定源，且不谎报新鲜度 | 主源 `cdn.jsdelivr.net/gh/magpie-community/plugins@main/registry.json`，备用 GitHub contents API；都失败时回内置快照并标 `source:'snapshot'` + `stale:true` + 抓取日期。缓存 10 分钟，`refresh=1` 强制重拉 |
| REQ-28 | **下载不等于落盘** | `POST /plugins/marketplace/fetch` 只返回 `{ filename, contentBase64, sha256, provenance }`；目录 mtime 前后不变；必须继续走既有 `preview` → 勾选 → `commit` |
| REQ-29 | 服务端**绝不接客户端 URL** | 请求体只认 `package`；带 `url` / `baseURL` 字段一律忽略；包名必须匹配 `@magpie-community/<合法字符>` 且出现在本次目录里；所有下载 URL 由常量前缀 + 校验过的包名/版本拼出 |
| REQ-30 | 下载内容的形状校验 | 解码后 ≤ 1 MiB、合法 UTF-8 文本、静态扫描必须推出 `XxxAuthPlugin` 命名导出；任一不过即 400 且不落盘；npm 通道 404 时回落固定仓库目录并回报 `channel:'github'` |
| REQ-31 | 供应链口径**不假装更强** | 装的是单文件 `index.mjs` 而非整个 npm 包，`dist.integrity`（针对 tgz）无可比对物；界面展示本次下载的完整 sha256 与来源 URL，commit 重算哈希；文案明说「来源固定不代表代码可信」 |
| REQ-32 | 一键断网 | `AIROUTER_PLUGIN_MARKETPLACE=off` 时取源码返回 403；目录仍可浏览离线快照 |

### 7.3 放开 D-11 后补上的四道护栏

1. **来源固定**：`cdn.jsdelivr.net`（目录 / npm 单文件 / 仓库单文件）、`registry.npmjs.org`（版本）、`api.github.com`（备用目录）四个固定前缀。本机实测 `raw.githubusercontent.com` 超时，故不用它。
2. **包白名单**：只接 `@magpie-community/*`，且必须是本次目录（live 或快照）里的条目；目录本身只从固定两端点拉取。
3. **形状与体积**：1 MiB 上限、UTF-8 往返、必须有 `XxxAuthPlugin` 导出、只列 `kind` 缺省/provider 类。
4. **哈希与知情**：完整 sha256 + 来源 URL 展示，预检页照常列 provider / 出站域名，勾选确认后 commit 重算。D-30 的四道闸门（入口不出目录 / 哈希钉死 / 显式确认 / 域名白名单）**一条都没减**。

> **残余风险**：CDN 与社区仓库的内容由第三方控制，AIRouter 没有签名可验。产品口径是「同权限 + 知情同意」，不是「沙箱隔离」。若将来需要更强保证，应改为下载 npm tarball 并校验 `dist.integrity`，再从中提取 `index.mjs` —— 本版没做，不宣称做了。

### 7.4 接口契约

| 方法 / 路径 | 入参 | 返回要点 |
|---|---|---|
| `GET /api/v1/admin/plugins/marketplace?refresh=1` | 无 | `{ enabled, available, source, stale, snapshotDate, fetchedAt, total, entries[], message }` |
| `POST /api/v1/admin/plugins/marketplace/fetch` | `{ package }` | `{ filename, contentBase64, bytes, sha256, providers, hosts, provenance:{channel,url}, requiresPreview:true }` |

`entries[]` 每项：`{ package, name, summaryZh, summaryEn, providers[], community, id, installed }`。**不返回外链图标**（避免前端加载任意图片带来的追踪与 SSRF 面）。

### 7.5 UI

```
安装插件                                     [x]
[ 插件市场 ] [ 手动上传 .mjs ]
[ 搜索…                              ] [刷新目录]
[ ] 只看未安装        ! 目录源不可达，显示内置离线副本
+----------------------------------------------+
| Demo Provider        [社区] [已安装]          |
| @magpie-community/opencode-demo-auth         |
| 演示用订阅插件                                |
| (demo)                    预检并安装 ->      |
+----------------------------------------------+
```

选中后**复用** §5.3 的预检页，只在其中加一行「来源：包名 + 固定 URL」；完成态与 §5.4 完全相同（「已安装，重启后生效」）。

## 8. 增量 · 一个插件多个账号（D-37 / REQ-33 ~ REQ-38）

**需求复述**：需求方 2026-11-12「一个插件只能登录一个账户吗，理论上可以登录多个」。
这不是新问题，而是 D-31 登录闭环把"凭据"按 `(plugin, provider)` 建成单行后留下的限制。
三选一确认范围后，按「完整支持多账号」实现。

| 编号 | 需求 | 验收 |
|---|---|---|
| REQ-33 | 同一插件/通道可存在多个账号，各有独立凭据 | 两次登录产生两份凭据，互不覆盖；数据面按账户取到各自的 token |
| REQ-34 | 界面能看见账号，并分别操作 | 插件卡片「账号」→ 列表显示名称/通道/登录态/账号 ID；每账号可登录、重新登录、登出、停用、启用、删除 |
| REQ-35 | 升级不破坏既有单账号 | 老凭据自动落 `default`，账户 `plugin_slot=null` 等价 default；不传 slot 的接口行为不变 |
| REQ-36 | 登出/删除不能误伤其它账号 | 带 slot 的登出只清一行；删除账号若发现槽位被共享则保留凭据 |
| REQ-37 | 多 provider 插件的每个通道都可用 | 启用为每个 provider 各建一条账户；停用遍历全部账户 |
| REQ-38 | 插件回写凭据不得串号 | 插件在登录 callback / 续期里调 `client.auth.set` 时，落到当前账号的槽位而不是 default |

**交互口径**：新账号创建后直接打开登录抽屉（不留「待登录」的空壳）；账号已绑定通道时抽屉里锁定 provider 选择，避免凭据写到另一条通道；删除与登出都要二次确认，文案列出具体后果。

**明确不做**（下一版候选）：自动为新账号建别名绑定（FR-24 不替使用者改选路）；按插件实例隔离账号级内存状态；把孤儿凭据（无账户引用）展示在界面上；把 `accountId` 升级为可编辑的账号显示名。

**残余风险**：插件实例按 provider 共享，若某个插件在闭包里缓存了账号级状态（余额、device_id 等），本版不做实例隔离；这类行为由插件自己负责，与 D-30「同权限 + 知情同意」口径一致。

