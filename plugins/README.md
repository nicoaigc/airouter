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

**主路径：界面上的插件市场。** 「插件管理」→「+ 安装插件」→ 默认打开 **插件市场**
（magpie 社区目录）→ 搜索并选中一个 → 「预检并安装」。
服务端会下载它的 `index.mjs`，预检页列出完整 sha256、provider、出站域名与来源 URL，
**勾选确认**后才落盘。装完只是「已安装」：还要在页面上**启用**（安装完成态有
「立即启用并生效」按钮），启用后代码立刻加载进进程，**不需要重启服务**，接着就能登录。
只有覆盖安装（同 id 已有代码驻留）才仍需重启 —— 界面会明确写出来。

目录里的插件是 `@magpie-community/opencode-*-auth` 这类订阅插件，
它们的 `index.mjs` 导出 `XxxAuthPlugin` 且带 `auth.loader(getAuth)` —— 与本网关的
运行时契约一致，所以**不需要 Bun、不需要适配层、不需要解 npm 包**。
`package.json` 里 `exports` 指向的 `opencode2.mjs` 是给 OpenCode 用的，别装那个。

界面安装的三条硬约束：

| 约束 | 为什么 |
|---|---|
| 落盘名恒为 `index.mjs` | 下载文件名常含空格/中文/括号，而 `entry` 要参与闸门①的路径校验。原始文件名只进响应体供追溯 |
| 入口单文件上限 1 MiB | 实测 AutoClaw 109 KB，1 MiB 已留 10× 余量。超限**不截断**——截断后的代码永远不等于源文件哈希 |
| 依赖逐文件 1 MiB / 整包 4 MiB / 最多 12 个 | 见下节「多文件插件包」。超出即整包拒装，不返回残包 |
| 上传体是 JSON `{ filename, contentBase64, files? }` | 本机边界（ADR-014）要求所有管理面写操作 `content-type: application/json`，`multipart/form-data` 会被 403 挡下 |

### 子模块管理的插件（modelscope、meoo）

`plugins/runtime/modelscope/` 与 `plugins/runtime/meoo/` 不是本仓库维护的副本，
而是 git 子模块，指向独立仓库：

| 目录 | 独立仓库 |
|---|---|
| `modelscope` | [`nicoaigc/magpie-plugin-modelscope`](https://github.com/nicoaigc/magpie-plugin-modelscope) |
| `meoo` | [`nicoaigc/magpie-plugin-meoo`](https://github.com/nicoaigc/magpie-plugin-meoo) |

上游 magpie / OpenCode 的入口层（`opencode.mjs`、`opencode2.mjs`）也在对应仓库里。
父仓库只记录一个**钉死的 commit**，不追踪目录里的文件内容。

- 新克隆必须先 `git submodule update --init --recursive`，否则目录为空，
  插件加载与 `modelscope-checkin.test.ts` 都会失败。
- 更新插件：在子模块里 `fetch` + `checkout <commit>`，回到父仓库
  `git add plugins/runtime/<id>` 后提交指针变更。**先核对**
  `manifest.runtime.sha256` 与 `index.mjs` 的实际哈希一致（独立仓库用
  `.gitattributes` 钉了 `eol=lf`，避免 Windows 上 CRLF 造成 `sha256_mismatch`）。
- 不要对这些插件用管理面的「覆盖安装 / 卸载」：落盘层会拒绝改写带 `.git`
  的目录（`VCS-managed`），这是防止子模块被递归删掉后父仓库只剩坏指针。
- 本机 HTTPS 不通时，用 SSH over 443 重写 URL 再初始化：

  ```bash
  git -c url."ssh://git@ssh.github.com:443/".insteadOf="https://github.com/" \
    submodule update --init -- plugins/runtime/modelscope plugins/runtime/meoo
  ```

### 在线市场的边界（D-36）

放开 D-11「不从网络下载安装包」之后，补的是这四道，不是把四道闸门放松：

| 边界 | 说明 |
|---|---|
| 来源固定 | 目录 `cdn.jsdelivr.net/gh/magpie-community/plugins@main/registry.json`；备用 `api.github.com` contents；源码 `cdn.jsdelivr.net/npm/<pkg>@<version>/index.mjs`，npm 没有的包回落到仓库 `packages/<id>/index.mjs`。本机 `raw.githubusercontent.com` 超时，故不用它 |
| 不接 URL | 请求体只认 `package` 名，且必须在当前目录里；带 `url` 字段会被忽略。让客户端决定下载地址等于把管理面变成 SSRF 代理 |
| 下载 ≠ 落盘 | 市场端点只返回 base64 + 哈希 + 来源，**不写磁盘不写库**；仍要走 `preview` → 勾选 → `commit`，commit 会重算哈希与 provider |
| 不假装能验签 | 装的是包内的入口 + 依赖文件集合，不是整个 npm tarball，npm 的 `dist.integrity`（针对 tgz）无可比对物。预检页展示**每个文件**的本次 sha256 与来源，勾选 = 知情同意，不是沙箱隔离 |

目录源不可达时会回落到**内置离线快照**，界面明确标「离线副本 + 抓取日期」，
不会假装显示的是当前最新清单。想彻底断网：`AIROUTER_PLUGIN_MARKETPLACE=off`。

本地已有的单个 `.mjs` 仍可用抽屉里的「手动上传 .mjs」Tab 安装，走的是同一条预检链路。

### 一个插件可以登录多个账号（D-37）

「插件管理」→ 卡片上的「账号」→ 账号列表。每个账号有**独立的一份凭据**，
可分别登录、登出、停用、删除；同一插件挂两个订阅号时，选路会把它们展开成不同候选。

| 事实 | 说明 |
|---|---|
| `default` 账号 | 启用插件时自动创建（每个声明的 provider 一条），兼容升级前的单账号行为 |
| 新增账号 | 起名 + 选通道，服务端生成槽位 id；**不拿插件返回的手机号/邮箱当主键**（可能为空、打码、续期时变化，会让「重新登录」变成「又多一个账号」） |
| 登出 | 只清这个账号的 token；账户与别名绑定保留，重新登录即可恢复，不会「退一个、全掉线」 |
| 删除账号 | 账户 + Key + 挂在它上面的别名绑定 + 该账号凭据一起删，不可撤销 |
| 参与投递 | 新建账号**不会**自动建别名绑定，仍需到「智能路由」手工绑定（FR-24：插件不替你改选路） |

### 立即生效与供应商记录（D-38）

装完插件点「**立即启用并生效**」，服务端就把代码 `import()` 进进程：登录方式列表当场可用，
`/auth/start` 不再 404。安装抽屉那次勾选已经把哈希、provider 与出站域名给你看过，
启用只是把「同意执行这份代码」记进数据库，**不是**跳过知情同意。

三道护栏保证不会装到别的东西：`plugin_registry.enabled=true` 是唯一授权凭据
（没启用时打开登录面板不会执行任何代码）；库里钉的指纹必须等于磁盘清单的
`runtime.sha256` 前 16 位；加载时再校一次入口文件的真实哈希。

**供应商页会显示插件账户，但它是只读的。** 类型列标「插件托管 · 只读」并写出通道名，
操作列只留一句「在「插件管理」中维护」。改名、改 base URL、启停、删除、增删 Key
都会被 403 挡回 —— 这些字段由插件清单与登录流程决定，手改会让库里的账户与
插件运行时对不上（轻则取不到凭据，重则把带 token 的请求打到插件不认的地址）。
要增删账号、启停或卸载，回到「插件管理」页操作。

已启用却一条账户都没有时（误删、清库、旧版本升级留下的历史数据），
插件加载成功会按声明的 provider 自动补建 default 账户；**只在一个都没有时补**，
你在插件页删掉的账号不会被刷新加回来。

一个边界：热加载意味着插件的**模块顶层代码**在「首次授权后的第一次相关请求」时运行，
不再只发生在启动阶段；它仍与网关同权限（D-30），不是沙箱隔离。覆盖安装、卸载后
旧代码仍在内存，这两种情况必须重启，界面如实显示「已停止 · 代码驻留」。

多通道插件（如 AutoClaw 的国内版 / 国际版）启用时会为每个 provider 各建一条账户 ——
在此之前，第二个通道即便登录成功也没有候选指向它。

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

> 仓库当前**不内置**声明式插件（`cursor-sub` / `copilot-sub` 已移除）。
> 声明式插件只需要一个 `plugins/<id>/manifest.json`，想用时自己放进去即可 ——
> 下面是通用步骤，把 `my-plugin` 换成你的目录名。

```bash
# 1. 查看已加载的插件与它声明的权限（放进目录后重启一次即可被发现）
curl --noproxy '*' -H 'X-Airouter-Local: 1' http://127.0.0.1:39000/api/v1/admin/plugins

# 2. 启用（必须逐项覆盖清单声明的 readablePaths，缺一条就 400）
curl --noproxy '*' -X POST -H 'X-Airouter-Local: 1' -H 'Content-Type: application/json' \
  -d '{"acknowledgedPaths":["~/.my-tool/token.json"]}' \
  http://127.0.0.1:39000/api/v1/admin/plugins/my-plugin/enable

# 3. 插件会创建一个 providerType=plugin:my-plugin 的账户
#    但它**不会自动建别名绑定** —— 绑定是你的路由决策，插件只提供模型
```

## 关于 ToS

启用插件意味着用你自己的订阅额度发请求。各供应商的使用条款由你自行核对
（本项目不绕过任何技术限制、不共享或转售账号）。

### 多文件插件包（D-39）

不少社区包不是单文件。minimax 的 `index.mjs` 会 import 同目录的
`connector-tools.mjs` / `web-tools.mjs` / `native.mjs`，`native.mjs` 又引用
`connector-tools.mjs`，后者用 `new URL("./matrix-tools.json", import.meta.url)` 读数据。
早期版本只下载 `index.mjs`，于是「安装成功」之后启用必然
`import_failed: Cannot find module`。现在：

| 环节 | 行为 |
|---|---|
| 市场下载 | 按源码里的 `./` 字面量求**传递闭包**，从同一通道、同一版本把依赖一起取回；每个文件带本次实测 sha256 与固定源 URL。任一依赖 404 就整包失败，不返回残包 |
| 预检页 | 逐个列出依赖文件名、体积、完整 sha256；缺依赖或出现 `../`/子目录引用时禁止提交并点名 |
| 落盘 | 入口 + 全部依赖 + `manifest.json` 写进同一个临时目录，再整体 rename；依赖名只能是同目录裸 `.mjs`/`.json`，且不能叫 `index.mjs` / `manifest.json` |
| 清单 | `runtime.files[]` 给每个依赖钉实测 sha256 |
| 加载 | 闸门②b 逐文件复核哈希；②c 再反过来从代码求闭包 —— 凡会被 import 却没钉住的文件一律 `dependency_not_pinned` 拒绝加载 |

**手动上传 .mjs 仍是单文件入口**：它没有 `files`，适合本来就不带依赖的包。
多文件包请走「插件市场」。CLI 安装器（`pnpm plugin:install`）暂不支持 `files`；
若你手工往插件目录放了兄弟文件，记得把它们写进 `manifest.json` 的 `runtime.files`
并填 sha256，否则加载时会被明确拒绝，而不是悄悄执行。

静态扫描只认字面量相对引用：运行时拼接出来的动态 import 无法在预检页列出，
也不会被闸门拦住。这与 D-30 已写明的「代码一旦 import 就与网关同权限」是同一条口径。

### provider 名字：别让驼峰切分把你的登录方式吃掉（D-40）

`MiniMaxCodeAuthPlugin` 该切成 `minimax-code` 还是 `mini-max-code`？导出名本身答不了
（驼峰不携带连字符位置），所以安装器会去源码里找同形字面量消歧。万一它还是猜错了，
症状不会说"provider 名字错了"，而是：

```text
插件状态：已加载 · 待登录
登录方式：（空）
```

原因是加载器的匹配比较宽松（名字够像就命中），而登录方式取用要求严格相等
（`auth.provider === 清单.providers[i]`）。两者不一致时插件能加载、登录方式恒空。

**自己核对**：预检页的 Provider 输入框填插件实际注册的那个 id。想看插件真正的 id：

```bash
grep -nE "id: *['\"]|providerId *:" plugins/runtime/<id>/index.mjs | head
```

预检页出现「provider 名字有歧义」的 warning 时，就是在提示这件事。
改完 id 需要重启服务才生效（进程里已是按旧 id 实例化的对象，热加载会如实回
`stale_code` 而不是假装已生效）。

### 账号与登录的层级（D-41）

层级是单方向的：**插件 → 账号 → 登录**。账号是容器（一份独立凭据），
登录是这个容器上的动作，所以登录按钮只出现在账号行内。

卡片上不再有"不指定账号的登录"。它看着方便，但多账号下说不清登的是谁，
而且会安静改掉 `default` 那个账号的凭据。现在卡片只显示概况
（「2 个账号 · 已登录 1 个」）和一个「账号」入口。

正确顺序：

1. 启用插件 —— **不会自动建账号**（D-43）。启用只做两件事：授权、把代码加载进进程
2. 打开「账号」→ 新增账号，**自己选登录通道**（插件有几个通道就列几个）
3. 对**那个账号**点「登录这个账号」
4. 需要第二个订阅号 → 再新增一个账号（可以选另一条通道），单独登录

为什么不再自动建：一个插件可能同时声明国内 / 国际两条通道（minimax 就是），
自动建两条的话总有一条你不用，还得手工删。用哪条通道只有你知道。

**没有账号就没有可登录的对象。** 如果你曾经删掉账号但凭据还在，
下次插件加载会把容器补回来（账号名会标注「（已登录）」）——
否则那份 token 谁都取不到，候选展开也永远进不了选路。

### 账号名可以改（D-44）

账号名是插件账户里**唯一**可以编辑的字段。点账号名进入行内编辑，回车保存、Esc 取消；
名称会自动全选，直接打字就覆盖。

为什么只有名称能改：`providerType` / `pluginProvider` / `pluginSlot` 三者共同决定
这个账号读哪份凭据，改其中任何一个都会让账户与凭据脱钩 —— 症状是「登录走完了
还是待登录」。所以它们在供应商页和插件页都是只读的，`name` 因为不参与任何查找
（选路靠 `accountPk`，凭据靠 `(pluginId, provider, slot)`），才可以自由改。

名称约束：去掉两端空格后不能为空、不超过 64 字符。空名会让这一行在列表里
无法辨认，所以会被拒绝。

### 插件账户的模型目录（D-45）

插件账户**不走** `/v1/models`。原因：它的 `openai_base_url` 是安装器写进去的
占位地址（清单 `allowedOutboundHosts[0]`，通常是登录站点而不是 API 端点），
拼上 `/v1/models` 必然 404。

模型清单来自插件自己：

```js
await inst.config(cfg)
cfg.provider['<你绑定的通道>'].models   // ← 「立即刷新」读的就是这份
```

所以插件账户的目录正确与否，取决于三件事：

1. 插件代码已加载（否则报 `plugin_not_loaded`，去插件页启用）
2. 账号绑定了某个 provider（否则报 `plugin_models_unavailable`）
3. 该 provider 在 `config()` 里注册了 `models`（否则同样 `plugin_models_unavailable`）

拿不到清单时**不会清空目录**，也不会把已有模型标成下线 —— 只会记一条
failed 的同步记录并说明原因。若真有个模型从清单里被删掉，那次刷新会把
它标 `unavailable`（物理行保留，已绑定的别名不会突然空掉）。

普通供应商账户不受影响，仍然按 `base_url` 发 `/v1/models`。

### 查额度与签到（D-46）

插件账号现在能查额度、也能手动签到 —— 这两个能力一直存在于插件里
（magpie 的 `auth.usage` / `auth.checkin`），只是先前网关没调用。

**查额度**：账号行点「查额度」，结果原地展开。显示什么由插件决定：

```text
autoclaw  余额 6,337 积分 · 每日签到「今日已签 ✓ +200」· 活动积分「剩 5,000」
minimax   套餐名 / 到期时间 / 积分余额 / 配额窗口
```

认识 `plan` / `balance` / `windows` 的会画成进度条与表格，其余字段原样列出 ——
所以任何插件都能显示，哪怕是没见过的。

查额度会真的发一次上游请求（几百毫秒到几秒），所以**不会自动加载**，
也不该拿来轮询。

**签到**：点「签到」，一天一次。

| outcome | 含义 |
|---|---|
| `claimed` | 刚刚领到（`credit` 是本次所得） |
| `done` | 今天早就签过（`credit` 是当日已得，不是本次） |
| `inactive` | 活动还没开始 |
| `ineligible` | 这个账号不参与签到 |

**不做每日自动签到。** 原因不是技术做不到，而是：加定时器要处理
多实例重复执行、失败重试、进程重启补跑；更实际的是 token 轮换风险 ——
autoclaw 的源码自己写着「不为签到去花 refresh token（每次消耗都多一分
轮换后写回失败 → 次日静默毁号的风险）」。无人值守地跑，这个风险
比手点一次高得多。想定时就配系统 cron 调那个 POST 端点。
