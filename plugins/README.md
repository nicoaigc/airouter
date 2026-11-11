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
| 启用后 | 立即可用 | 还需登录；且要先进 `RUNTIME_PLUGINS` |

> 本文件早先写着「不执行代码」，那是 D-11 时代的说法。
> D-30 已**显式放宽**：magpie 生态的插件全是可执行 JS（OAuth 流程、
> refresh 轮换、请求改写无法用 JSON 表达），所以开了 `runtime` 这道口子，
> 代价是**四道闸门**（入口不出目录 / 哈希钉死 / 显式确认 / 域名白名单）。

## 装一个运行时插件

**别手工做** —— 算哈希和填 `providers` 两步错了都不报错，
只表现为「登录不了」。用安装器：

```bash
# 1. 先看它会读什么、连哪里（不落盘）
pnpm plugin:install ./下载的插件目录 --id my-plugin --dry-run

# 2. 确认域名无误后安装（只处理本地已有文件，不联网下载）
pnpm plugin:install ./下载的插件目录 --id my-plugin

# 3. 按输出提示设置环境变量并重启
#    RUNTIME_PLUGINS=autoclaw,my-plugin
# 4. 面板「插件管理」→ 启用（确认执行代码）→ 登录
```

安装器**不 import 插件代码**——只静态扫描源码拿导出名与域名。
「为了安装先执行」等于把四道闸门里的①③直接绕过去了。

`runtime.providers` 必须和插件的命名导出对得上：加载器把 `autoclaw-cn`
拼成 `AutoclawCnAuthPlugin` 去找。对不上时加载"成功"但 `auth` 恒空，
报错说"这个 provider 不支持登录"，与真实原因（名字填错）毫无关系。
安装器会按命名规则自动反推，并优先采用源码里的 `providerId` 字面量。

```bash
# 升级插件后核对清单是否还和文件一致（哈希/provider/id 三项）
pnpm plugin:install --verify my-plugin
```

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
