# 插件目录

每个子目录一个插件，内含 `manifest.json`。**默认全部停用**，需在管理面逐个启用。

## 两种执行模型（风险不同，别混为一谈）

| | 声明式（`subscription`） | 运行时（`runtime`） |
|---|---|---|
| 目录 | `plugins/<id>/` | `plugins/runtime/<id>/` |
| 做什么 | 按清单读本机文件里的 token，发到声明的域名 | **在网关进程里执行第三方 JS** |
| 代码 | 不执行 | 执行（与网关同权限） |
| 授权 | `acknowledgedPaths`（读哪些文件） | `acknowledgedCode`（在你进程里跑代码）+ 路径 |
| 凭据来源 | 启用时从文件读 | **登录流程**拿 OAuth token |
| 启用后 | 立即可用 | 还需登录；代码未加载时需**重启**（授权已写库，不必改 `RUNTIME_PLUGINS`） |

> 本文件早先写着「不执行代码」，那是 D-11 时代的说法。
> D-30 已**显式放宽**：magpie 生态的插件全是可执行 JS（OAuth 流程、
> refresh 轮换、请求改写无法用 JSON 表达），所以开了 `runtime` 这道口子，
> 代价是**四道闸门**（入口不出目录 / 哈希钉死 / 显式确认 / 域名白名单）。

## 装一个运行时插件

**主路径：界面安装。** 「插件管理」页 → 右上角「+ 安装插件」→ 选一个 `.mjs`
→ 预检（会列出完整哈希、provider、出站域名）→ 勾选确认 → 确认安装。
装完只是「已安装」：**代码要等重启后才加载**，之后还要在页面上启用与登录。

界面安装的三条硬约束：

| 约束 | 为什么 |
|---|---|
| 落盘名恒为 `index.mjs` | 下载文件名常含空格/中文/括号，而 `entry` 要参与闸门①的路径校验。原始文件名只进响应体供追溯 |
| 单文件、上限 1 MiB | 实测 AutoClaw 109 KB，1 MiB 已留 10× 余量。超限**不截断**——截断后的代码永远不等于源文件哈希 |
| 上传体是 JSON `{ filename, contentBase64 }` | 本机边界（ADR-014）要求所有管理面写操作 `content-type: application/json`，`multipart/form-data` 会被 403 挡下 |

### 命令行安装（保留，但不是主路径）

CLI 仍然可用，行为与界面一致（同一份静态扫描代码，`entry` 也固定 `index.mjs`）：

```bash
# 1. 先看它会读什么、连哪里（不落盘）
pnpm plugin:install ./下载的插件目录 --id my-plugin --dry-run

# 2. 确认域名无误后安装（只处理本地已有文件，不联网下载）
pnpm plugin:install ./下载的插件目录 --id my-plugin

# 3. 界面「插件管理」→ 重启 → 启用（确认执行代码）→ 登录
```

### `RUNTIME_PLUGINS` 已降级为兼容层

授权源已迁到数据库（`plugin_registry`），界面上的启用/停用直接写库。
启动时的求解规则是 **DB 覆盖 env，绝不并集**：

| 情形 | 采纳 | 附加动作 |
|---|---|---|
| DB 有记录 `enabled=true` | 加载 | — |
| DB 有记录 `enabled=false`，env 也列了 | **不加载（DB 覆盖）** | 启动 warn |
| DB 无记录，env 列了 | 加载 | **回填** DB 一行，此后 DB 权威 |
| DB 无记录，env 未列 | 不加载 | — |

**为什么不能是并集**：并集下会出现「界面停用 → 重启 → env 那行让它又活了」，
而界面（读库）一直显示已停用 —— 使用者没有任何办法发现这件事。
这是本需求里唯一一处安全语义。

所以 `RUNTIME_PLUGINS` **可留可删**：留着只影响"DB 里没有行的插件"（会回填），
删掉之后一切以界面为准。新装插件不再需要改它。

安装器**不 import 插件代码**——只静态扫描源码拿导出名与域名。
「为了安装先执行」等于把四道闸门里的①③直接绕过去了。
静态推断的实现已经从脚本下沉到 `@airouter/plugins` 的
`plugin-source-scan.ts`，界面与 CLI 共用同一份（各写一份必然漂移，
症状是"同一份文件经两条入口装出两份不同的清单"）。

`runtime.providers` 必须和插件的命名导出对得上：加载器把 `autoclaw-cn`
拼成 `AutoclawCnAuthPlugin` 去找。对不上时加载"成功"但 `auth` 恒空，
报错说"这个 provider 不支持登录"，与真实原因（名字填错）毫无关系。
安装器会按命名规则自动反推，并优先采用源码里的 `providerId` 字面量。

```bash
# 升级插件后核对清单是否还和文件一致（哈希/provider/id 三项）
pnpm plugin:install --verify my-plugin
```

### 卸载：请在界面上做

「插件管理」页每张运行时插件卡片都有「卸载」。它会一次做完四件事：

1. 删除 `plugins/runtime/<id>/` 整个目录（不可撤销）
2. 把账户置 `disabled`，但**保留账户与别名绑定**（路由时跳过）
3. 删除 `plugin_credentials` 里该插件的**全部** provider 行（重装后需重新登录）
4. 删除 `plugin_registry` 那行，并写一条 `operation_traces`

**不要在命令行手工 `rm -rf` 插件目录**：目录删了但库里还有行，启动时会出现
"库里有、磁盘没有"的鬼状态；账户与已登录凭据也不会被清掉 ——
表现为"卸载了却还在花额度"。

卸载后卡片会显示「**已停止 · 代码驻留**」，而不是从列表消失。
这是刻意的：Node 无法 unloading 已 `import()` 的 ESM，代码仍在进程内存里跑着，
闭包里握着的 token 也一起驻留。列表里藏起来会让人以为已经彻底清掉。
**执行权限要重启后才真正撤销。**

## 三个必须知道的约束

| 约束 | 说明 |
|---|---|
| 只读声明的路径 | 清单 `permissions.readablePaths` 之外的文件，一个字节都不读 |
| 域名白名单**管不住**运行时插件 | 插件可以自己 `fetch`，白名单只约束"它声明了什么"。**装第三方插件必须亲眼看代码连哪个域名** |
| 启用须显式确认 | 声明式要覆盖全部声明路径；运行时还要额外传 `acknowledgedCode` |
| 无自动发现 | 不会主动扫描你本机有哪些 AI 工具；必须手动放置清单 |

## 为什么"不自动发现"

自动扫描 `~/.cursor`、`~/.config/github-copilot` 是最容易做的"贴心功能"，
也是最危险的一个：它在你明确知道要读哪些文件之前，先把本机凭据摸了一遍。
顺序必须是 **先声明 → 再授权 → 最后才读**。

## 声明式插件的启用步骤

```bash
# 1. 查看已加载的插件与它声明的权限
curl --noproxy '*' -H 'X-Airouter-Local: 1' http://127.0.0.1:39000/api/v1/admin/plugins

# 2. 启用（必须逐项确认声明路径）
curl --noproxy '*' -X POST -H 'X-Airouter-Local: 1' -H 'Content-Type: application/json' \
  -d '{"acknowledgedPaths":["~/.cursor/token.json","~/.cursor/auth.json"]}' \
  http://127.0.0.1:39000/api/v1/admin/plugins/cursor-sub/enable

# 3. 插件会创建一个 providerType=plugin:cursor-sub 的账户
#    但它**不会自动建别名绑定** —— 绑定是你的路由决策，插件只提供模型
```

## 关于 ToS

启用插件意味着用你自己的订阅额度发请求。各供应商的使用条款由你自行核对
（本项目不绕过任何技术限制、不共享或转售账号）。
