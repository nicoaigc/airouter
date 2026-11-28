# meoo — Meoo 秒悟

Meoo（<https://meoo.com>）的运行时插件：**浏览器授权自动取项目服务 AK + 积分余额卡 + OpenAI 兼容网关转发**。

上游是 MIT 许可的 `@fish-under-sea/opencode-meoo-auth`，本目录是它在 AIRouter 运行时契约上的移植版。

## 装法与登录

**本目录已经放在插件运行时目录里了，不要跑 `plugin:install`** —— 安装器的目标正是 `plugins/runtime/meoo`，对已存在的目录会报「目标已存在」（除非 `--force`），而且它会用扫描结果**重新生成 `manifest.json`**，把下面手工写的 `loginHints` 冲掉。

直接在管理面「插件管理」里对 `meoo` 点**启用**并确认执行第三方代码即可。清单 `manifest.json` 的 sha256 已按当前 `index.mjs` 钉好；若改了入口，必须重算哈希填回清单，否则加载器拒绝。

要装到另一个 AIRouter 实例时，复制整个 `plugins/runtime/meoo/` 目录（含这三个文件）过去，保持哈希不变。

启用后，在账号抽屉里登录。三种方式：

| 方式 | 类型 | 何时用 | 能看到积分卡 |
|---|---|---|---|
| 浏览器授权 | oauth | **推荐**。点一次授权，身份/项目/云服务 AK 全自动解析 | ✅ 是 |
| 复用本机登录态 | oauth | 本机已有 dsh-meoo-connect / meoo-proxy 的登录态时，免点授权 | ✅ 是（前提同左） |
| 项目服务 AK | api | 不想走浏览器，手填 `meoo_project_service_v1.…` | ❌ 否 |

**积分卡只有 oauth 方式能看**：积分读的是控制面 `/account/points`，需要 OAuth access token；手填的项目服务 AK 没有账号身份，读不到积分。想看余额就用浏览器授权登录一次。

### 多个项目时自动选一个（不用去网页设默认）

Meoo 的项目服务 AK 挂在**项目**名下，所以浏览器授权必须挑一个项目做归属。上游插件在这里遇到多项目会直接报错让你去 meoo.com 设默认项目——本版改成自动选，优先级：

1. 环境变量 `MEOO_PROJECT_ID=<项目 id>`（想精确指定时用，id 就是 meoo.com 项目 URL 里那串）
2. 上次登录记录里的项目
3. meoo.com 账号的默认项目
4. 名字含 `AI / 模型 / model / claude / 会话` 的项目
5. 项目列表第一个

**积分是账号级的**（余额卡读 `/account/points`，不带项目 id），选哪个项目都调同一个网关、扣同一份积分；项目只决定 AK 挂在谁名下、调用记在哪个项目。选中的项目会显示在积分卡的「AK 归属项目」一行，随时能核对。要换项目：设 `MEOO_PROJECT_ID` 后重新登录一次。

## 三种登录各做什么

- **浏览器授权**：Authorization Code + PKCE（public client）。插件起一个 127.0.0.1 的临时 HTTP 服务接回调，校验 `state` 与 PKCE `code_verifier`，换到 token 后自动查身份 → 选项目（没有就建一个「AI 服务」）→ 取/开通云服务 → 拿到项目服务 AK，一起存进账号凭据。回调只监听 loopback，不写任何本机文件。
- **复用本机登录态**：只读 `$DSH_HOME/meoo/state.json` 与 `~/.meoo-proxy/config.json`（dsh 优先、缺的互填），不写回。这两个路径在 AIRouter 里通常不存在；找不到会明确报错，不影响另外两种方式。它读的是进程可直接访问的文件（运行时插件 import 后与网关同权限，见 `packages/plugins/src/runtime.ts` 头注释），不经过清单的 `readablePaths` 闸门。
- **项目服务 AK**：粘贴后先用网关 `/models` 校验一次（401/403 会提示「确认是项目服务 AK 且项目已开通云服务」），再存为 api 型凭据。注意区分 `meoo_ak_…`（用户 Key，会被拒绝）与 `meoo_project_service_v1.…`（项目服务 AK）。

## 积分卡读什么

控制面 `GET /open/v1/cli-compat/account/points`，并行读 `/account/entitlement`（只读展示，失败不影响余额）：

- `availableBalance` → 余额窗口（`balance` + `display`，只显示数字不画百分比条）
- `totalConsumed` → 「已用」，`frozenBalance` → 「冻结」
- `activeGrants[].grantDetails[].expiresDate` → 最近一批积分的到期日
- 套餐权益里的 `daily_login` → 「每日登录」赠送额度（**只读展示**）

Meoo 的每日积分是服务端在正常登录时发放的，插件**不代签、不模拟登录、不调领取接口**。

## 转发与模型

- 网关：`https://api.meoo.host/meoo-ai/compatible-mode/v1`，`Bearer <项目服务 AK>`
- 不自带适配器：`config()` 声明 `@ai-sdk/openai-compatible`，由宿主 SDK 走网关
- `loader()` 返回的 `apiKey` 是 OAuth 账号解析出的项目服务 AK（或手填的那个），宿主据此补 Authorization 头
- token 会在过期前 60 秒（`refresh`）自动续期；refresh 用单飞 + 60 秒缓存，避免并发续期把一次性 refresh token 用废

**静态基线**是 `config()` 里写死的 10 个模型：

```
qwen3.8-flash      qwen3.8-max        qwen3.7-max        qwen3.7-plus
deepseek-v4.1-flash-1017  deepseek-v4-pro-0813  deepseek-v4-flash-0731
glm-5.2-fast-preview  glm-5.2  qwen3-vl-plus
```

⚠️ **但目录刷新不是只读静态表**：AIRouter 的 `packages/catalog/src/plugin-models.ts` 是 D-69 版本，会把静态基线传给插件的 `provider.models()` 钩子并注入账户凭据。本插件实现了这个钩子，刷新时会：

1. 带项目服务 AK 请求网关 `GET {gateway}/models`，取权威列表；
2. 对 7 个「文档写了但网关 `/models` 可能不列」的候选 id（`qwen3-vl-plus`、`glm-5.3`、`kimi-k3` 等）逐个发 **1-token 的 chat 探针**，网关接受才补进目录，4 条并发；
3. 目录缓存在进程内存 10 分钟，所以同样的探针最多每 10 分钟一轮。

**这些探针是真实请求，会消耗 Meoo 积分**（每个只回 1 token，量很小，但不是零）。任何一步失败都会回退到静态基线，不会清空目录。`MEOO_EXTRA_MODELS=id1,id2` 可以追加自己的候选，同样要过探针。

Kimi K3 / GLM-5.3 / MiniMax 走的是 Meoo 的 **Agent Run** 产品（`/open/v1/projects/<id>/agent/runs`），不是这个 OpenAI 兼容网关 —— 探针会判定它们不可用，本插件接不到，那类模型需要单独的 meoo-agent 插件。

每个模型带 `variants`：low / medium / high 三档思考强度，网关实测接受且真的影响思考长度。

## 出站域名

```
meoo.com  api.meoo.host
```

OAuth 的 127.0.0.1 回环由插件自己起服务，静态扫描器按约定排除回环地址，不进白名单。

## 与上游的差异（四处，均为 AIRouter 适配）

1. **`client.auth.set` 调用形状**。上游用新版 magpie 的 `set({ path: { id: 'meoo' }, body })`，AIRouter 宿主只认 `set(provider, auth)`（见 `packages/api/src/plugin-auth-host.ts`），已改为：

   ```js
   client.auth.set('meoo', updated)
   ```

   不改的后果：登录本身能成，但 **OAuth 续期后的回写会被当成 unknown provider 丢掉**，表现为过一段时间要重新登录。

2. **手填 AK 方式声明 `prompts`**。AIRouter 前端只渲染 `methods[].prompts`，不读 `method.placeholder`。上游那条路径是 `method:'code'` 且无 `prompts`，在 AIRouter 里会被渲染成写死「验证码」、`inputmode="numeric"` 的输入框——用户得在错误的提示下粘贴字母数字混合的 AK。本版补了 `prompts: [{key:'ak', ...}]`，`authorize` 直接从 `inputs.ak` 取，一步完成；旧 code 路径作为兼容分支保留。

3. **积分到期日改为独立 window**。上游把最近到期日放在余额 window 的 `runsOutAt` 字段，AIRouter 的 `usageWindows()` 不读它，会静默丢弃。本版改为追加一个 `{name:'最近到期', display, aside:true}` 窗口，确保可见。

4. **多项目不再报错**。上游在 `pickProject()` 遇到多个项目就抛错，要求去 meoo.com 设默认或手填 AK。本版自动选一个（见上文优先级），并把归属项目名回显到余额卡。改这个的前提是积分账号级、项目只影响 AK 归属，选错不影响余额。

除这四处外，PKCE 流程、控制面端点、模型目录、token 续期等逻辑与上游一致。原 MIT 版权声明见同目录 `LICENSE`。

多账号安全：AIRouter 在调用 `loader()` / `usage()` / `refresh()` 时用 `pluginSlotContext.run(slot, …)` 包住（见 `plugin-bridge.ts` / `plugin-account-routes.ts` / `plugin-checkin-routes.ts`），因此 `client.auth.set('meoo', …)` 会写回当前账号的槽位，不会串号。

## 边界与纪律

- 调用消耗 Meoo 账号自身额度，不绕过任何计费；本插件与 Meoo 官方无隶属关系。
- 控制面的业务错误走 HTTP 200（`{"success":false,...}`），`controlCall` 会在这一层拦下并转成异常。
- 401 时强制续期重试一次；续期失败（无 refresh token 或 refresh 被拒）标 `signIn: expired`，指向重新登录。
- 凭据只存宿主的账号记录，插件不落地任何文件（复用本机登录态那条路径只读不写）。
