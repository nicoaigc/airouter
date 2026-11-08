# 插件目录

每个子目录一个插件，内含 `manifest.json`。**默认全部停用**，需在管理面逐个启用。

## 关键约束

| 约束 | 说明 |
|---|---|
| 只读声明的路径 | 清单 `permissions.readablePaths` 之外的文件，一个字节都不读 |
| 只发声明的域名 | 清单 `permissions.allowedOutboundHosts` 之外的域名，一个请求都不发 |
| 启用须逐项确认 | 调用 enable 时必须传 `acknowledgedPaths` 覆盖全部声明路径 |
| 无自动发现 | 不会主动扫描你本机有哪些 AI 工具；必须手动放置清单 |
| 不执行代码 | 插件是**声明式配置**，不是可执行代码。网关进程里有全部上游密钥，不为此开放代码执行 |

## 为什么"不自动发现"

自动扫描 `~/.cursor`、`~/.config/github-copilot` 是最容易做的"贴心功能"，
也是最危险的一个：它在你明确知道要读哪些文件之前，先把本机凭据摸了一遍。
顺序必须是 **先声明 → 再授权 → 最后才读**。

## 启用步骤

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
