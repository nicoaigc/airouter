# 02 · 技术架构与架构决策记录（ADR）

| 项 | 内容 |
|---|---|
| 版本 | v2.2（插件与模型目录能力扩张；v2.1 为单人应用范围收缩，v2.0 为 Node 技术栈变更，v1.1 为对抗式审查修订版） |
| 适用 | AIRouter 纯 Web 服务端（**单人 / 单实例 / 仅监听 `127.0.0.1`**） |
| 上游文档 | [01 PRD](./01-PRD-AIRouter-v1.0.md) · [06 v2.0 评估](./06-技术栈变更评估与v2.0修订记录.md) · [07 v2.1 评估](./07-单人应用范围收缩与v2.1修订记录.md) · [08 能力盘点](./08-Magpie能力盘点与新增功能候选.md) · [09 v2.2 变更评估](./09-插件与模型目录能力扩张与v2.2修订记录.md) |
| 口径 | **全栈 Node.js + TypeScript**；Fastify 5 + Node 22 LTS；PostgreSQL + Drizzle ORM；**不使用 Tauri 2、不使用 Rust、不引入 Bun**；**单人 / 单实例 / 仅本机、无管理员与账号体系**（ADR-014）；**插件默认全停 + 权限清单、模型目录仅拉已配置供应商**（ADR-015 / ADR-016） |
| 版本说明 | 本文所列版本为 2026-11-04 公开检索结果，仅用于选型判断；**实施前以 npm registry 与项目 lockfile 为唯一事实源**，PRD 不锁定小版本。检索要点：Fastify 5.x 文档线（5.10.x）可用、5.9.0 发布于 2026-06-28，Fastify 5 要求 Node.js ≥20；Drizzle `onConflictDoUpdate` 支持 PG 原子递增 |

---

## 1. 技术栈

### 1.1 后端（Node.js monorepo）

| 层 | 选型 | 选型理由 | 关键注意点 |
|---|---|---|---|
| 运行时 | **Node.js 22 LTS**（需求方选定） | LTS 支持周期长、生态稳定 | 版本在 `.nvmrc` / `package.json#engines` / 容器基础镜像**三处固定**；若团队标准升级到更新 LTS，须走变更评估；Fastify 5 要求 Node ≥20 |
| 语言 | **TypeScript 5.x**（`strict: true`） | 前后端共享契约类型，降低双协议字段漂移 | **类型不等于运行时校验**：请求体、配置导入、SSRF 地址必须另做运行时校验（NFR-13） |
| HTTP 框架 | **Fastify 5.x** | JSON Schema 校验、插件封装、生命周期 hook、低开销；`fastify.log` 内置 pino | v5 `listen()` 仅接受选项对象 `{ port, host }`；插件作用域为「父→子」，与 Express 全局中间件模型不同；`reply.hijack()` 见 §3.3 |
| 运行时校验 | **TypeBox / zod** + Fastify JSON Schema | 契约校验与 TS 类型共用单一定义 | 校验失败统一映射 422 `invalid_request`，不得抛裸异常 |
| 上游 HTTP | **undici `fetch` / `request` + `AbortController`** | Web `ReadableStream` 支撑 SSE 逐块转发；Node 内置 fetch 底层同为 undici | 按上游分组配置连接池 / Dispatcher；客户端断开必须把 `abort()` 传播到上游，否则上游继续计费 |
| 数据库 | **Drizzle ORM + `pg`（node-postgres）** | 类型安全、贴近原生 SQL、迁移可审查 | 原子计数用 `onConflictDoUpdate({ target, set: { count: sql\`table.count + 1\` } })`；`setWhere` 与 `targetWhere` 语义不同，禁止混用；迁移用 `drizzle-kit` |
| 本机边界 / 跨站防护 | **无账号相关依赖**：Fastify `onRequest` hook + `@fastify/cors`（白名单默认空） | v2.1 取消 `@fastify/cookie` / `@fastify/csrf-protection` / `@node-rs/argon2` | `listen({ host: '127.0.0.1' })` 为默认且 CI 断言；管理面写操作校验 `X-AIRouter-Local: 1` + `Content-Type: application/json` + `Host`/`Origin`；跨站简单请求 403（FR-01′ / NFR-16 / ADR-014） |
| 密码学 | Node `crypto`（哈希 / 随机）；**不做 AES 加密**（ADR-018） | 上游密钥**明文存储**（D-17），客户端 Key 存哈希 | 撤销主密钥；替代防线为响应字段白名单 + `redactText`/`redactDeep` 脱敏 + 明文列禁入业务层（CI 断言）；库文件按密钥对待 |
| 可观测 | `pino`（Fastify 内置）+ `AsyncLocalStorage` | 结构化 JSON 日志，`trace_id` 贯穿异步链路 | **序列化层白名单**：正文对象（`messages` / `choices` / 图片 base64）整体丢弃而非截断（D-14）；脱敏在序列化层统一做；`/health` 与 `/ready` 分离；监控 event-loop lag（NFR-14） |
| 插件运行时（v2.2） | **Node 原生模块 + 权限清单**，无第二运行时 | 编译期注册或本机目录显式放置；默认全停 | 清单 `permissions` 校验失败**拒绝加载**；进程内任意代码执行，不得靠「仅本机」兜底；不引入 Bun / 不从网络安装（ADR-015 / NFR-17） |
| 模型目录刷新（v2.2） | 复用 `undici` + 既有 SSRF 校验链，固定 `/v1/models` | 目的地仅派生自已校验 `base_url`；后台 / 手动任务 | 超时 / 响应体上限 / 逐条 schema 校验；失败保留上次快照；**禁止进入推理热路径**（ADR-016 / NFR-18/19） |
| 测试 | **Vitest** + `light-my-request` / Supertest | 与 Vite 前端同一测试栈 | 每用例独立临时 PG schema 并跑全量迁移；禁止 `skip` 累积；v2.2 追加插件清单与目录畸形响应 mock 用例 |
| 包管理 | npm / pnpm workspaces（Q-09 待定） | 多包共享契约类型 | **lockfile 入库 + CI 强制 `npm ci`**；`npm audit` 高危为 0；产物附 SBOM（NFR-15） |
| API 文档 | `@fastify/swagger` / Scalar | 由 schema 生成 OpenAPI | Could 级，M2 后补 |

> **不再使用**：Rust / tokio / axum / tower-http / sqlx / reqwest / serde / tracing / utoipa / Cargo workspace。Rust 重新引入的触发条件见 ADR-011。

### 1.2 前端

Vue 3 + Vite + **TypeScript** + vue-router（history 模式）+ Tailwind。保留旧系统管理后台的信息架构（见 PRD 附录 C），**去掉** PWA / Service Worker / 托盘 / Chrome `--app` 窗口耦合。前后端**同仓 monorepo**，共享 `packages/contracts` 的 API 契约类型与 zod schema（v2.0 相对 Rust 方案的主要收益：契约定义只有一份）。同源部署，静态资源由 `@fastify/static` 托管或交给反向代理。

### 1.3 部署

**仅本机单人部署**：`listen({ host: '127.0.0.1' })`，Node 22 常驻进程 + PostgreSQL（本机或本地容器）+ 静态资源；`docker compose`（app + PG）或 systemd / Windows 服务 / 用户级自启均可。**无需 TLS / 反向代理 / 证书**（无对外流量）。**不再有** PyInstaller / exe / 代码签名 / 多平台 WebView QA，也**不再是单二进制**：需管理 Node 运行时、依赖树、锁文件与安全补丁节奏（NR-19）。若未来需 LAN / 公网访问，按 ADR-014 触发条件恢复完整鉴权与 TLS，不得直接改 `host`。

---

## 2. 方案对比（技术维度汇总）

| 维度 | A 纯 Web Node（采纳） | B Tauri 2 桌面 | C 双壳 | D 沿用 FastAPI |
|---|---|---|---|---|
| 核心逻辑复用 | 需重写，但独立 package 后可长期演进 | 同 A，另加 IPC 层 | 同 A，另加两套适配 | 直接复用 |
| 并发正确性 | PG 原子 SQL + 单线程事件循环（内存态无数据竞争，但 `await` 交错仍需显式闸门） | 同 A | 同 A | 单进程内存态问题保留 |
| 安全边界工作量 | **小**（v2.1：仅本机绑定 + 跨站写防护，无账号体系） | 小（本机信任） | 大 | 大且需补 |
| 部署复杂度 | 中（常驻服务 + Node 运行时 + DB + TLS） | 低（安装包） | 高（两套） | 低（Python 运行时） |
| 跨平台成本 | 低（服务端容器 / 进程） | 高（三套 WebView + 签名） | 高 | 中 |
| 与需求方最终口径 | ✅ 一致（D-01′ / D-02） | ❌ 已推翻 | ❌ 过度设计 | ❌ 违背技术栈换代 |

**推荐结论**：A。被否决方案与演进触发条件见 [01 PRD §5](./01-PRD-AIRouter-v1.0.md)、[06 文档 §2](./06-技术栈变更评估与v2.0修订记录.md)。本文以下所有设计均以 A 为前提；若后续重新引入桌面壳，只应作为 `packages/core` 之上的新增交付层，不得回改核心。

---

## 3. 分层架构

```mermaid
flowchart TB
  subgraph Client["客户端（同一台本机，唯一使用者）"]
    SDK["OpenAI SDK / Anthropic SDK / CLI"]
    Browser["浏览器管理后台 (Vue 3 SPA，无登录页)"]
  end

  subgraph App["AIRouter 单进程 (Node 22 / Fastify 5)"]
    MW["插件层：127.0.0.1 绑定 · 自定义头/Host/Origin 校验 · CORS 白名单 · trace_id · 脱敏 · 超时 · 体限制"]
    API["API 层 (Fastify Router)<br/>数据面 /v1/* · /openai/v1/* · /anthropic/v1/*<br/>管理面 /api/admin/* · /api/v1/admin/* · /health"]
    CORE["核心层 packages/core<br/>选路 · fallback · 协议转换 · 熔断 · 限流 · 配额 · 计量"]
    STORE["存储层 packages/storage<br/>Drizzle · 仓储 · 迁移 · 原子计数 · 预聚合"]
    STATE["单实例状态<br/>Map: 熔断 / 在途 / 滑动窗口"]
    EXTN["扩展层 packages/plugins · packages/catalog<br/>插件默认全停 · 清单权限校验 · 模型目录只读"]
  end

  EXT["上游供应商<br/>OpenAI 格式 / Anthropic 格式"]
  DB[("PostgreSQL (已冻结)")]
  KMS["主密钥：env / OS keyring"]

  SDK --> MW --> API --> CORE
  Browser --> MW
  CORE --> STORE --> DB
  CORE --> STATE
  CORE -.候选 / 目录.-> EXTN
  CORE -->|undici + AbortController| EXT
  STORE -.加密.-> KMS
```

### 3.1 monorepo package 划分

| package | 职责 | 依赖方向 |
|---|---|---|
| `packages/contracts` | 前后端共享的 API 契约类型、zod/TypeBox schema、统一错误码 | 无业务依赖（**v2.0 新增，Rust 方案下无对应物**） |
| `packages/core` | 领域模型与业务规则：候选展开、选路策略、熔断状态机、限流契约、计量归一化 | 不依赖 HTTP / DB 具体实现（端口接口） |
| `packages/protocols` | OpenAI ↔ Anthropic 请求/响应/SSE 双向转换，带 `converter_version` | 依赖 core 与 contracts |
| `packages/storage` | Drizzle schema、`drizzle-kit` 迁移、仓储、原子计数 SQL、预聚合、保留清理 | 实现 core 定义的接口 |
| `packages/upstream` | undici 客户端、连接池、429 退避、首 chunk 探测、SSE 转发与取消传播 | 依赖 core |
| `packages/api` | Fastify Router、插件、**本机边界 hook**、错误映射、静态托管 | 依赖以上全部 |
| `packages/admin` | 管理面 handler、**操作留痕（无操作者）**、导入导出 | 依赖 api / storage |
| `packages/plugins`（v2.2） | 插件清单校验、默认全停注册表、显式授权、订阅凭据读取与三种能力接口；**不自带路由/限流/日志** | 依赖 core 的候选契约；被 `api` 装配 |
| `packages/catalog`（v2.2） | 模型目录拉取、schema 校验、只增不删合并、同步报告；目录**只读于选路** | 依赖 upstream 的已校验 Dispatcher + storage；不反向被 core 依赖 |
| `packages/app` | 服务入口：装配、配置加载、探针、定时任务、优雅关闭 | 组装 |

> **约束**：单文件 ≤ 800 行（NFR-12）；`core` 不反向依赖 `api`；禁止不可达转换代码（旧系统约 400 行 `is_anthropic` 恒 False 的遗留不得重现）；包边界由 CI 依赖方向检查守护，取代 Rust 方案下编译期的 crate 边界保证。

### 3.2 请求链路（对照旧系统 10 步 → 新 8 步）

| 步 | 新系统 | 相对旧系统的修正 |
|---|---|---|
| 1 | Fastify 插件校验本机来源 / 管理面自定义头，数据面校验客户端 Key | 旧系统「不带 Key 直接放行」→ 强制拒绝；v2.1 管理面不再有账号鉴权 |
| 2 | 别名 → 候选（Key 粒度），排除不可用 / Open 熔断 | 用统一 `key_pk`（修 RK-03） |
| 3 | 策略排序 + 原子限流计数 | 旧「SELECT→运算→UPDATE」→ PG 原子 SQL（修 RK-04） |
| 4 | 协议转换 + undici 转发，首 chunk 前置探测 | 旧系统空流只能在响应开始后报错（修 RK-11）；`AbortController` 取消传播 |
| 5 | SSE / JSON 回传，保留 usage 扩展字段 | 清理 400 行不可达转换代码；`hijack()` 链路计量兜底（NR-20） |
| 6 | 3 次退避 + `Retry-After` 透传 + fallback | 吸收旧系统未提交的加固改动 |
| 7 | 原子回写配额/用量，UTC 落日志 + 分钟预聚合 | 三套时间口径 → 单一 UTC（修 RK-05）；cached 口径统一 |
| 8 | 终态落 1 条日志；全失败 503 `all_failed` | 聚合表补保留策略与 `key_pk` 维度（修 RK-12）。**v2.3**：落库前先算 `request_shape`（FR-29），正文对象直接丢弃不落任何介质 |

### 3.3 关键机制设计要点

- **原子计数**：`db.insert(table).values(...).onConflictDoUpdate({ target: [bucketUtc, keyPk, model], set: { requestCount: sql\`${table.requestCount} + 1\` } })`，生成 `INSERT ... ON CONFLICT DO UPDATE SET request_count = request_count + 1`。**禁止先读后写**；`setWhere`（更新动作条件）与 `targetWhere`（冲突目标条件）语义不同，分开使用。
- **时间**：全链路 `timestamptz` / UTC 毫秒；分钟桶键为 UTC 整分钟；展示层传 `tz` 参数转换。**禁止** ISO 带时区串与 UTC 空格串直接比较（旧系统告警漏数据的根因）；JS `Date` 序列化统一走同一个 UTC 构造函数，禁止 `toLocaleString()` 参与存储。
- **熔断**：`Map<(key_pk, model), State>` + 显式状态对象。⚠️ **Node 单线程不等于无竞态**：`await` 之间的交错仍会造成 check-then-act 竞态，Half-Open 的 `probeInFlight` 闸门必须是**同步置位**（判断与置位之间不夹 `await`），只放行 1 个探测。多实例时状态必须外置（ADR-004 触发条件）。
- **SSE**：`reply.hijack()` + `reply.raw.writeHead(...)` 手动写流；先缓冲至首个有效 chunk 再返回客户端（FR-09）；`reply.raw.on('close')` 清理定时器并**兜底落 1 条终态日志**（`onSend` 已被绕过，计量不能依赖它）；客户端断开时 `AbortController.abort()` 取消上游请求。统一封装为 `SseWriter`，禁止各 handler 直接操作 `reply.raw`（NR-20）。
- **协议转换**：`packages/protocols` 输入/输出为显式 TS 类型 + zod 运行时校验；未知字段保留（避免丢上游扩展字段）；每次转换记录 `converter_version` 与 `protocol_mode`，失败样本可回放。CPU 密集的大体转换不得阻塞事件循环（NFR-14 / NR-18）。
- **密钥**：写入时 AES-256-GCM 加密并计算 `fingerprint`（用于列表展示与审计）；响应层统一字段白名单；pino 脱敏 hook 处理日志与错误体。
- **正文零存储（v2.3 / D-14）**：请求与响应正文**不写 DB、不写日志文件、不落临时文件、不进错误体**，且**不提供开启开关**（出现此类配置项按 `unsupported_config_ignored` 忽略并告警）。替代物是 `request_shape`（FR-29）：只含整数与枚举，单条 < 512 B。AI 代理类产品最容易在「先存下来方便排查」上失守，这条是**不可协商的硬约束**，验收靠 schema 断言 + 日志正文关键词扫描双保险。
- **插件（v2.2）**：`plugin_registry.enabled` 默认 `false`；启动时校验清单 `permissions` 与指纹，失败即拒绝加载；运行时按清单白名单约束可读路径与出站域名；订阅 token / cookie / 刷新令牌只在内存或加密态流转，**不进 pino 序列化字段**；插件抛错走 `plugin_failed` 并跳过其候选，安全校验失败则拒绝（ADR-015 / NFR-17）。
- **模型目录（v2.2）**：`packages/catalog` 只从 `packages/upstream` 已绑定校验后 Dispatcher 的地址取数，固定 `/v1/models`；合并规则为「只增不删 + 人工项不覆盖 + 消失标 `unavailable`」；目录表**不参与**候选展开，选路只读 `alias_bindings`；刷新失败保留上次快照并写 `model_catalog_sync_runs`（ADR-016 / FR-28）。
- **`usage_mode`（v2.2）**：收尾统一写 `native` / `estimated` / `unknown`；后两者在预聚合中单独计数，不与精确 token 合计混算（FR-26 / NR-24）。

---

## 4. 工程规范

| 项 | 规则 |
|---|---|
| 仓库 | M0 初始化 git；**lockfile / `package.json` 入库**；`.nvmrc` + `engines` 固定 Node 22；`.env` 不跟踪（`.gitignore` 明确）+ git 历史清理 |
| CI | `tsc --noEmit` / `eslint` / `vitest` / `npm audit`（高危=0）/ `drizzle-kit check` / 前端 build / **本机边界扫描（绑定地址断言 + 跨站简单请求 403 + 非本机连接拒绝）** / 包依赖方向检查 / 单文件行数门禁 / SBOM 产物校验 / **v2.2 追加：插件清单校验断言（缺 permissions 即拒绝加载、默认 `enabled=false`）、环回 / 私网目录地址拒绝样本、目录畸形响应不清空断言、后台刷新期间 event-loop lag 报表** |
| 测试 | 每个用例独立临时 PG schema 并跑全量迁移；核心回归集来自旧系统 457 用例的相关子集；≥60 组协议转换样本；100 并发计数断言；流中断开「有且仅有 1 条日志」断言 |
| 可观测 | JSON 结构化日志 + `trace_id`（AsyncLocalStorage）；`/health`（存活）与 `/ready`（依赖就绪）分离；**event-loop lag 单独采集**（NFR-14）；指标由预聚合表供看板 |
| 发布 | 语义化版本 + CHANGELOG；产物附 commit hash 与 SBOM；镜像多阶段构建且 `npm ci --omit=dev`；构建前校验工作区干净（避免旧系统「源码/HEAD/产物三方不一致」） |
| 文档 | `docs/` 为唯一事实源；ADR 只追加不改写，状态变更用新 ADR 取代并标注 `Superseded by`；代码变更必须同步 ADR 或 PRD |

---

## 5. API 契约

> **v2.0 说明**：本章为产品契约，与实现语言无关，相对 v1.1 **原样保留**。

### 5.1 端点矩阵

| 类别 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| 数据面（规范） | `POST /v1/chat/completions`、`GET /v1/models` | Bearer 客户端 Key | OpenAI 格式，流式/非流式 |
| 数据面（Anthropic） | `POST /anthropic/v1/messages` | Bearer 客户端 Key | Anthropic Messages 格式 |
| 数据面（兼容） | `/openai/v1/*`、`/api/v1/*` | Bearer 客户端 Key | 灰度期保持路径兼容，响应头带 `Deprecation` |
| 管理面（规范） | `/api/v1/admin/*` | **仅 `127.0.0.1` + 写操作自定义头 / `Host`·`Origin` 校验**（无账号） | 供应商 / 别名 / Key / 配置 / 日志 / 统计 / 告警 / 配额 / 操作留痕 |
| 管理面 · 配置域（M1 已落地） | `GET/POST /suppliers`、`GET/PATCH/DELETE /suppliers/{id}`、`POST /suppliers/{id}/enable`·`/disable`、`GET/POST /suppliers/{id}/keys`、`PATCH/DELETE /keys/{id}`、`POST /keys/{id}/enable`·`/disable`、`GET/POST /aliases`、`DELETE /aliases/{alias}`、`POST /aliases/{alias}/enable`·`/disable`、`GET/POST /aliases/{alias}/bindings`、`POST /aliases/{alias}/bindings/reorder`、`PATCH/DELETE /bindings/{id}`、`GET/POST /client-keys`、`POST /client-keys/{id}/enable`·`/disable`、`GET /provider-types`、`PUT /provider-types`、`PATCH/DELETE /provider-types/{key}` | 同上 | **24 个端点接通真实数据库**。上游 Key 列表只返回掩码；客户端 Key 明文仅创建响应出现一次且带 `no-store`；`PATCH` 不接受 secret（轮换是独立动作）。详见 [18 文档](./18-管理面CRUD落地记录.md) |
| 管理面（兼容） | `/api/admin/*` | 同上 | 52 个旧端点按能力域收敛后兼容，**不因路径兼容豁免边界校验** |
| 管理面 · 插件（v2.2） | `GET /api/v1/admin/plugins`、`POST /api/v1/admin/plugins/{id}/enable`、`POST /api/v1/admin/plugins/{id}/disable` | 仅 `127.0.0.1` + 写操作自定义头 / `Host`·`Origin` 校验 | 列表只返回状态与权限摘要，**不返回任何凭据**；启用需显式授权并记录将读取的本机路径 |
| 管理面 · 模型目录（v2.2） | `GET /api/v1/admin/model-catalog`、`POST /api/v1/admin/model-catalog/refresh`、`GET /api/v1/admin/model-catalog/sync-runs` | 同上 | 不接受任意目录 URL；刷新为后台任务，返回 `run_pk`；报告不含响应正文 |
| 数据面 · 模型列表（v2.2） | `GET /v1/models` | Bearer 客户端 Key | 在既有模型清单基础上合并**已启用插件**上报的模型，标注来源插件 |
| 探针 | `GET /health`、`GET /ready` | 仅本机（免自定义头） | 不返回任何配置或版本敏感信息 |
| 静态 | `/*`（SPA fallback） | 免鉴权 | 同源部署 |

> 旧系统 52 个管理端点按能力域分布（实测）：suppliers 16 / mappings 11 / client-keys 7 / provider-types 4 / config 3 / logs 2 / stats 2 / circuit-breaker 2 / info·performance·alerts·quota·model-quota 各 1。新系统按域合并，**端点数量不是目标，能力覆盖与鉴权覆盖才是**。

### 5.2 统一错误码契约

| HTTP | `error.code` | 触发 | 是否可重试 |
|---|---|---|---|
| 401 | `client_key_missing` / `client_key_invalid` | FR-02 | 否 |
| 403 | `client_key_disabled` / `forbidden` | 停用 Key / 越权 | 否 |
| 404 | `model_not_found` | 别名无绑定 | 否 |
| 422 | `import_validation_failed` / `invalid_request` | 配置导入 / 请求体非法 | 否 |
| 413 | `payload_too_large` | 请求体超过上限（默认 16 MiB，见 D-28） | 否（重发同样的体不会成功） |
| 429 | `rate_limit` / `upstream_rate_limit` | 本地限流 / 上游 429 | 是（带 `Retry-After`） |
| 502 | `empty_stream` / `conversion_error` | 空流 / 转换失败 | 是（内部已 fallback） |
| 503 | `all_failed` / `storage_unavailable` | 全候选失败 / DB 不可用 | 视情形 |

响应体统一 `{ "error": { "code", "message", "trace_id", "details" } }`；`details` 禁止含密钥、完整请求体、上游主机凭据。

### 5.3 开放平台 API 专项清单

| 项 | 本版规则 |
|---|---|
| 接口契约 | 统一错误体 + `trace_id`；扩展字段透传不丢（OpenAI `usage` / `prompt_tokens_details`） |
| 认证鉴权 | **v2.1**：管理面无账号，靠 `127.0.0.1` 绑定 + 跨站写防护；数据面 Bearer 单一客户端 Key；无匿名放行（ADR-014 / NFR-16） |
| 上游地址安全（SSRF） | 纯 Web 新增攻击面：`base_url` / `anthropic_base_url` 由本人配置，保存时校验协议（仅 http/https）、禁止私网/环回/链路本地/保留地址与内网域名，解析后逐 IP 校验并防 DNS rebinding；运行时按允许列表出站。**v1.1 由 AD-07 补入**，验收见 [01 PRD NFR-13](./01-PRD-AIRouter-v1.0.md)。v2.0 补充：Node 侧须用 `dns.lookup` 结果逐 IP 校验并对 undici Dispatcher 做地址绑定，不能只校验输入字符串 |
| 限流配额 | 本地策略 + 上游响应头回写；原子计数；429 带 `Retry-After` |
| 幂等重试 | 可选 `Idempotency-Key`（TTL 5 min，估算待确认）；上游 429 最多 3 次退避；空流前置 fallback |
| 计量计费 | 本版只做用量计量不做计费；`input/output/cached` 归一化；幂等 + T+1 对账 + 重复转发告警为底线三件套 |
| 版本兼容与弃用 | 旧路径兼容至 v2.0 之前；`Deprecation` / `Sunset` 响应头；弃用需提前公告 |
| 沙箱 / 文档 | M2 提供 mock 上游与 ≥60 组验收样本；OpenAPI 文档站为 Could |
| 扩展能力（v2.2） | 插件默认全停 + 清单权限 + 显式授权（ADR-015 / NFR-17）；目录仅拉已校验供应商 `/v1/models`、只读于选路、失败保留快照（ADR-016 / NFR-18/19）；订阅型上游 `usage_mode` 三态（FR-26） |

---

## 6. 架构决策记录（ADR）

> 规则：只追加不改写；状态变更用新 ADR 取代并标注 `Superseded by` / `Amended by`。v2.0 新增 ADR-011~013；**v2.1 新增 ADR-014 并 Supersedes ADR-007**；**v2.2 新增 ADR-015 / ADR-016，Amends ADR-011 / ADR-014 / ADR-004 的对应约束**。

### ADR-001 · 交付形态选择纯 Web 服务端，不使用 Tauri 2

- **状态**：Accepted（2026-11-04，需求方二次拍板）｜**Amended by ADR-011**（实现语言由 Rust 改为 Node，交付形态结论不变）
- **背景**：首轮需求明确「技术栈变更为 Tauri 2」，二轮需求方反问「纯 web 是不是就不用 Tauri 了」，最终确认「推翻首轮，只要纯 Web」。
- **决策**：采用服务端 + Vue SPA；Tauri 2 / 桌面壳 / 托盘 / exe 打包全部移出范围。
- **理由**：Tauri 解决的是「常驻进程的本机交付」（托盘、单实例、自动更新、密钥不出本机、免部署），而需求方要的是浏览器可访问的服务端；核心逻辑本就是独立模块，桌面壳不产生额外业务价值；省去跨平台 WebView 兼容与代码签名成本。
- **代价**：暴露面扩大，鉴权 / 会话 / CSRF / CORS / 密钥托管 / 服务化部署从「可省」变成 P0（见 NR-01、PRD §5.1 变更评估）。**v2.1 修正（ADR-014）**：确认单人仅本机后，账号 / 会话 / CSRF / 服务化部署与 TLS 不再需要；保留并强化的是本机绑定与跨站写防护（NFR-16 / NR-21），密钥托管与脱敏不变。
- **被否决**：Tauri 桌面壳、双壳（本期无桌面诉求，过度设计）、沿用 FastAPI。
- **重新引入触发条件**：≥2 个明确客户提出桌面交付需求，或合规要求密钥不得离开终端；触发时以核心层之上新增交付层的方式评估，不改核心。**未触发不启动**。

### ADR-002 · 全量 Rust 重写，不保留 Python sidecar

- **状态**：**Superseded by ADR-011**（2026-11-04 技术栈变更）
- **原决策**：旧系统仅作参考实现，不搬代码、不嵌 Python 运行时。
- **保留部分**：「不保留 Python sidecar / 旧系统仅作参考实现」的结论在 ADR-011 中继续有效；被取代的仅是「用 Rust 重写」这一实现选型。

### ADR-003 · HTTP 框架选 axum 0.8 + tokio + tower-http

- **状态**：**Superseded by ADR-012**（2026-11-04 技术栈变更）

### ADR-004 · 数据存储主选 PostgreSQL，SQLite 仅作单机 profile

- **状态**：Accepted（**Q-02 于 2026-11-04 冻结为 PostgreSQL + Drizzle**）｜**Amended by ADR-013**
- **决策**：默认 PostgreSQL；SQLite 单机 profile 降级为**非默认路径**，重启该选项须走变更评估。
- **理由**：旧系统 SQLite 读-改-写非原子 + WAL 未 checkpoint 是 P0 缺陷；PG 天然支持原子递增、并发写、`timestamptz`、JSONB。
- **触发条件**：实例数 ≥2 **强制**状态外置（Redis 或 DB），届时新增 ADR 说明。Q-01 仍决定部署拓扑与是否多实例。
- **实施注意**：v1.1 曾提示「若选 SQLite，`01 PRD §10.1` 的 PG 方言 DDL 需重做」——**该风险因 Q-02 冻结 PG 已消除**。

### ADR-005 · 全链路单一 UTC 时间口径

- **状态**：Accepted（v2.0 不变）
- **决策**：所有存储时间为 `timestamptz` / UTC 毫秒；分钟桶键为 UTC 整分钟；展示层按时区参数转换；所有范围查询走同一个时间构造函数。
- **理由**：旧系统三套口径导致告警过滤字符串比较恒 False、状态码分布少 8 小时换算。
- **禁止**：ISO 带 `+08:00` 串与 UTC 空格串直接比较；同列混存秒/毫秒精度；用 `toLocaleString()` 参与存储。

### ADR-006 · 密钥候选统一 `key_pk`，废除逻辑序号

- **状态**：Accepted（v2.0 不变）
- **决策**：`key_pk` 为全局唯一标识，贯穿配额、限流窗口、熔断、日志、统计、前端筛选；schema 中不存在 `key_index` 类字段；迁移时旧 `key_id` 语义作废。
- **理由**：旧系统自增主键与 0 基逻辑序号错配，导致配额耗尽 Key 无法被排除（RK-03）。

### ADR-007 · 管理面 Session + 数据面 Bearer Key 双轨鉴权

- **状态**：**Superseded by ADR-014**（2026-11-04 单人应用范围收缩；Q-03 关闭）
- **原决策**：管理面账号密码 / 引导 token + 服务端可撤销会话 + CSRF；数据面强制 Bearer Key。
- **失效原因**：需求方确认产品为单人本机应用，无管理员与账号体系；本机信任边界恢复后，完整身份体系不再产生对应用户价值。
- **保留部分**：「旧系统不带 Key 放行与 52 端点零鉴权不可沿用」的判断仍有效；数据面 Bearer Key 校验保留（FR-02），但仅作单一主体兼容与归属，不再承担多主体隔离。

### ADR-008 · 双协议用独立 handler + 共享 core，转换层单独成模块

- **状态**：Accepted｜**Amended by ADR-011**（`crate` → monorepo `package`，决策本身不变）
- **决策**：OpenAI 与 Anthropic 入口各自 handler，共享同一套选路/熔断/计量；`packages/protocols` 负责双向转换并记录 `converter_version`。
- **理由**：旧系统 `api/openai_routes.py` 里约 400 行 Anthropic 转换代码因 `is_anthropic` 恒 False 不可达，是双轨耦合的反面教材。
- **保留**：`provider_type` 与协议解耦的设计、上游流式协议三态（`native/openai/auto`）思路，但 `auto` 的记忆状态改为显式状态对象（单实例内存 / 多实例外置）。

### ADR-009 · 灰度期保持旧端点路径兼容

- **状态**：Accepted（v2.0 不变）
- **决策**：`/openai/v1/*`、`/api/v1/*`、`/anthropic/v1/*`、`/api/admin/*` 全部可用；新规范路径并行存在；旧路径带 `Deprecation` / `Sunset` 头，弃用不早于 v2.0。
- **理由**：双跑灰度要求路径兼容，使切流无需改客户端代码。**v2.1 修正（ADR-014 / D-09）**：切换需同时改 base URL 与客户端 Key **两处配置**；唯一使用者可一次性完成，不需要过渡期，回滚同为两处回改（≤5 分钟）。
- **代价**：短期维护两套路径映射，用 CI 兼容测试集约束。

### ADR-010 · 前端保留 Vue 3，去掉桌面 / PWA 耦合

- **状态**：Accepted（v2.0 不变，且因全栈 TypeScript 而强化）
- **决策**：Vue 3 + Vite + TypeScript + Tailwind；history 路由；同源部署；移除 PWA、Service Worker、Chrome `--app`、托盘交互。
- **理由**：旧前端信息架构可复用，桌面耦合在纯 Web 形态下无价值；新增 TypeScript 用于与 API 契约类型对齐（v2.0 起前后端共享 `packages/contracts`）。

### ADR-011 · 后端改用全栈 Node.js + TypeScript，不使用 Rust

- **状态**：Accepted（2026-11-04，需求方拍板 D-01′）｜**Supersedes ADR-002，Amends ADR-001 / ADR-008**
- **背景**：v1.0~v1.1 基线为「全量 Rust 重写」；本轮需求方明确「这个项目用 Node 开发」，并确认替换范围到「后端网关、管理 API、定时任务全部 Node.js + TypeScript」。
- **决策**：后端全栈 Node.js + TypeScript；前端 Vue 3 不变；Rust / Cargo workspace 全部退场。旧系统仍仅作参考实现，**不保留 Python sidecar**。
- **理由**：① 需求方口径；② 前后端同语言，双协议契约类型只需一份（`packages/contracts`），减少字段漂移；③ 团队无需 Rust 技能与跨平台编译链；④ npm 生态在 HTTP/SSE/鉴权/ORM 上成熟，M0 可快速出骨架。
- **代价**：① 失去单二进制与编译期类型/借用检查，包边界要靠 CI 依赖方向检查守护；② 单线程事件循环的 CPU 密集转换与 P99 抖动（NR-18 / NFR-14）；③ npm 供应链攻击面（NR-19 / NFR-15）；④ 需管理 Node 运行时、锁文件与安全补丁。
- **被否决**：Rust 全量重写（需求方推翻）、Hono + Node 24（生态中间件较少）、NestJS 11（样板与启动开销偏高）、Express 5（校验/会话/CSRF/SSE 需全自行拼装）、Node 主 + Rust native addon（两套工具链，复杂度最高）、Node 壳 + Python sidecar（照搬安全与并发债）。
- **重新引入 Rust 的触发条件**：出现量化证据表明 Node 事件循环无法满足 NFR-03/04，且经 worker_threads / 流式解析优化后仍不达标；届时**仅允许**以 napi-rs addon 或独立 sidecar 承载热点路径，不得整体回退到 Rust 重写。**未触发不启动**。
- **保留不变**：22 条 FR、迁移 5/11 基准、双跑灰度、RICE 分值、M0~M4 分期、17 项既有风险数值（详见 [06 文档 §3](./06-技术栈变更评估与v2.0修订记录.md)）。

### ADR-012 · HTTP 框架选 Fastify 5 + Node.js 22 LTS

- **状态**：Accepted（D-05）｜**Supersedes ADR-003**
- **备选**：Hono + Node 24、NestJS 11、Express 5 + undici（否决理由见 ADR-011）。
- **理由**：Fastify 5 内置 JSON Schema 校验、插件封装与 pino 日志，SSE 可经 `reply.hijack()` + `reply.raw` 手动控制；与 TypeScript 契约共用；`light-my-request` 便于端点测试。
- **约束**：Node 22 LTS 在 `.nvmrc` / `engines` / 容器镜像三处固定（Fastify 5 要求 Node ≥20）；`listen()` 用选项对象；**所有 SSE 必须走统一 `SseWriter`**，`hijack()` 后 `onSend` 被跳过，`close` 事件兜底终态日志与计量（NR-20）；客户端断开用 `AbortController` 传播到上游；CI 固定 `tsc --noEmit` / `eslint` / `vitest` / `npm audit`。
- **M0 spike 必答**：`hijack()` 链路的计量兜底、undici 取消传播、event-loop lag 基线（Q-10）。

### ADR-013 · 数据层选 PostgreSQL + Drizzle ORM，Q-02 冻结

- **状态**：Accepted（D-06，2026-11-04）｜**Amends ADR-004**
- **备选**：PostgreSQL + Prisma（原子计数需 `$executeRaw`）、SQLite 单机 profile（需重做 PG 方言 DDL）、暂不冻结（保留 Q-02）。
- **理由**：Drizzle 类型安全且贴近原生 SQL，`onConflictDoUpdate` 可直接生成 PG 原子递增，正好对应 FR-12；`drizzle-kit` 迁移产物为可审查 SQL；PG 方言（`timestamptz` / JSONB / `ON CONFLICT`）与 `01 PRD §10.1` 既有 schema 完全对齐，**无需重做 DDL**。
- **约束**：`setWhere` / `targetWhere` 语义分离；所有计数写入必须原子，禁止先读后写；每用例独立临时 PG schema；`drizzle-kit check` 纳入 CI；SQLite profile 仅在通过变更评估后才可启用。
- **Q-01 影响（v2.1）**：已冻结为单实例仅本机；不再有多实例分支，本 ADR 的「实例数 ≥2 强制外置」降级为触发条件监控。

### ADR-014 · 单人应用采用本机信任边界，不建账号体系

- **状态**：Accepted（2026-11-04，需求方拍板 D-07 / D-08 / D-09）｜**Supersedes ADR-007**；Amends ADR-001 / ADR-004 / ADR-009
- **背景**：需求方明确「这是单人应用，不需要管理员，不需要密钥转换窗口」，并确认部署为「仅本机 + 无账号」、密钥流程为「取消窗口与过渡期」。
- **决策**：
  1. 服务默认且仅监听 `127.0.0.1`；取消账号、密码、角色、会话 Cookie、CSRF Token、引导 token、SSO、登录页、审计中的操作者维度。
  2. **网络层隔离不足以替代边界控制**：管理面写操作强制自定义头 `X-AIRouter-Local: 1` + `Content-Type: application/json` + `Host`/`Origin` 校验，拦截浏览器对本机端口的 `no-cors` 跨站简单请求（NFR-16 / NR-21）。
  3. 数据面保留单一 Bearer 客户端 Key（兼容旧 SDK 与用量归属），不承担多主体隔离。
  4. 取消密钥轮换窗口、责任人、公告、值守与过渡期双 Key；切换与回滚均为「base URL + 客户端 Key」两处配置的一次性变更。
  5. **不随本 ADR 降级**：响应字段白名单 / 日志导出脱敏 / SSRF 双重校验 / `.env` 与 git 历史清理。
     （原表述含「密钥静态加密」，已按 **ADR-018 / D-17** 撤销——本机无 keyring 时该防护不成立。
     替代约束见 ADR-018：明文列禁入业务层 + 候选结构不带明文 + 全出口脱敏。）
- **理由**：① 使用规模恒为 1，账号与角色的收益为零而成本与安全复杂度不为零；② 本机绑定消除了局域网 / 公网攻击面；③ 唯一使用者可自行改两处配置，无需过渡窗口；④ 但本机不等于无攻击面，故必须保留第 2 条的最小防护。
- **代价 / 风险**：无凭证管理面对本机恶意进程与恶意网页开放了理论通道（NR-21）；无法区分操作者，也不满足需要可追责审计的合规场景。
- **重新引入账号体系的触发条件（写死，未触发不启动）**：① 服务需被本机以外任何主机访问（LAN / 公网 / 对外反代）；② 使用人数 >1 且需区分操作者或权限；③ 合规要求配置变更可追责。任一触发即须走变更评估，按 ADR-007 恢复完整鉴权，**不得在现架构上「临时加个密码」了事**。对应待确认项 Q-12。
- **与 ADR-009 的关系**：路径兼容结论保留，但「只改 base URL」改为「改 base URL + 客户端 Key 两处」，ADR-009 的「理由」相应修正。

### ADR-015 · 订阅能力采用自研 Node 原生插件，默认全停并强制权限清单

- **状态**：Accepted（2026-11-05，需求方拍板 D-10 / D-11 / D-12）｜**Amends ADR-011 / ADR-014**
- **背景**：需求方要求「集成借用其它 AI 工具模型的能力，以插件形式处理」。查证表明该能力本质是「把本机已登录的订阅包装成 provider」，且社区插件生态依赖 Bun（[08 文档 §2](./08-Magpie能力盘点与新增功能候选.md)）。
- **决策**：
  1. 在 `packages/plugins` 定义 Node 原生插件契约（清单 `id` / `version` / `permissions` / `protocols`，`listModels` / `getCredentials` / `sendRequest` 三类能力）；**不引入 Bun**、不把 magpie 当上游网关、不从网络安装任意包。
  2. **默认全部停用**，逐个显式启用；**自动发现默认关闭**，授权时列出将读取的本机凭据路径；清单校验失败拒绝加载，不是降级放行。
  3. 插件只产出 OpenAI Chat / Anthropic Messages 两种上游形态；路由、限流、熔断、日志仍由 `packages/core` 统一承担，插件不得自带。
  4. 凭证沿用 FR-03 的字段白名单与脱敏（**静态加密已按 ADR-018 撤销，改明文存储**）；token / cookie / 刷新令牌不落日志、不进导出，只记指纹；新增 `usage_mode` 三态（FR-26）。
  5. NFR-13 的环回例外限定为「固定 `127.0.0.1` + 固定端口 + 进程归属校验」，禁止由配置任意指定环回地址；安全类校验失败必须拒绝，业务类插件异常不阻断核心转发。
- **理由**：① 保持 ADR-011 的单运行时基线；② 插件是进程内任意代码执行，在「无账号 + 仅本机」下必须靠清单与默认全停收敛；③ 与 ADR-014 的本机信任边界一致——本机绑定不能替代权限清单。
- **代价 / 风险**：NR-22（4×5=20 高）、NR-23（服务条款）、NR-24（计量失真）；自研首个订阅通道工作量显著高于「直接串联现有网关」，但换来无外部进程依赖与可控的信任边界。
- **被否决**：magpie 作上游（双网关串联 + 环回例外，计量/限流重复）、兼容 Bun / OpenCode 插件生态（推翻单运行时）、只立框架不做订阅（不满足诉求）、Claude CLI 桥接与每日 warm-up（外部进程 / 条款风险，W-07 / W-08）。
- **重新评估触发条件（写死）**：① 需支持第三方来源插件安装；② 需引入第三 / 第四协议；③ 需把订阅能力提供给本人以外的任何人（此时按 ADR-014 / Q-12 恢复完整鉴权与独立合规评审）。任一触发须走变更评估，**未在清单内的路径不得静默打开**。
- **合规边界**：MIT 只覆盖第三方代码；本设计仅参考通用机制与信息架构，不复制其代码 / 文案 / 界面，产品名不使用其商标；订阅复用可能触及上游服务条款，D-12 为使用者自查口径，本 ADR 不作法律判断。

### ADR-016 · 模型目录自动刷新仅取已配置供应商，不引入第三方元数据服务

- **状态**：Accepted（2026-11-05，需求方「模型目录自动刷新 这个可以做」+ 方案 A 推荐）｜**Amends ADR-004 / NFR-13**
- **背景**：v2.1 的模型清单全靠手工录入（FR-05），旧库另有 16 条 `supplier_models` 作解析字典；供应商增删模型后手工清单会过期。
- **决策**：
  1. 取数目的地**仅**派生自已通过 NFR-13 保存 + 出站双重校验的 `base_url`，固定 `/v1/models` 路径；**不接受用户另填任意目录 URL**，不新增外部域名、不引入第三方模型元数据服务（[09 文档 §4.2](./09-插件与模型目录能力扩张与v2.2修订记录.md) 方案 A）。
  2. 目录表 `model_catalog` **只读于选路**：选路只用 `alias_bindings.real_model`，不读目录表；同步留痕写 `model_catalog_sync_runs`。
  3. **只增不删、绝不改写人工数据**：新模型插 `source=discovered`，消失的模型标 `status=unavailable`；人工项与别名绑定不被覆盖；失败保留上次快照，不清空写入（FR-28）。
  4. 超时 ≤5 s（估算，Q-16）、响应体大小上限、逐条 schema 校验；沿用 DNS 逐 IP 校验与防 rebinding；刷新为后台 / 手动任务，**禁止进入推理热路径**（NFR-19）。
  5. 迁移联动：旧库 16 条 `supplier_models` 保留为解析字典与 `source=legacy`，不被刷新结果覆盖（[03 文档 §3.2](./03-存量迁移与Provider下线方案.md)）。
- **理由**：① 唯一不引入第二个外部信任源的方案，符合「仅本机、不对外」；② 单人场景只需免手打模型名；③ 目录只读、绑定不被覆盖，避免把外部接口的波动直接传导到生产选路（NR-26）。
- **代价 / 风险**：元数据仅标准字段（无 reasoning 级别 / 上下文长度）；外部接口不稳定与响应污染由 NR-25 跟踪；SSRF 面扩大由 NFR-18 与 CI 拒绝样本集兜底。
- **被否决**：B（A + 第三方元数据服务）、C（仅手工导入）、D（插件自行上报目录）；理由见 [01 PRD §5.4](./01-PRD-AIRouter-v1.0.md)。
- **演进触发条件（写死）**：「≥2 个已配置供应商不提供标准 `/v1/models`」或「确有按 reasoning 级别 / 上下文长度筛选的实际诉求」→ 走变更评估后按方案 B 引入第三方元数据服务，并同步补许可核查、离线降级与允许列表例外（Q-17）。**未触发不启动**。


### ADR-017 · 请求与响应正文零存储，用请求画像替代，不提供开关

- **状态**：Accepted（2026-11-05，需求方「请求记录里的真实聊天记录可以不用存储，占用空间太大」）｜**Amends FR-18 / NFR-09 / NFR-10**
- **背景**：FR-18 原口径是「正文默认不落库，**可配置开关**」，即保留了开启能力。这在 AI 代理产品里是典型陷阱：一旦能开，出问题时第一反应就是「先开了抓数据」，随后正文开始堆积（含用户隐私与上游密钥），而单人应用没有 DBA 帮忙清理。用户直接指出体积问题，等于否掉了这个逃生口。
- **决策**：
  1. **正文零存储**：请求/响应正文不写 DB、不写日志文件、不落临时文件、不进错误体；**不提供开启开关**（配置里出现此类项按 `unsupported_config_ignored` 忽略并告警）。
  2. **用 `request_shape` 请求画像替代**（FR-29）：只含整数与枚举（消息条数、角色序列、文本字节、图片数量与体积、工具数量与名称、特性位、单条最大字节、粗估 token），单条 < 512 B，不存任何文本、工具参数值、图片数据。
  3. **能力边界**：后台**不提供**查看原文功能；需要复现时由使用者在 P10 临时会话自行粘贴内容重放（相同形状可一键重放）。
  4. **保留期上调**：正文零存储后容量不再是约束，`request_logs` 7 → **30 天**、`request_stats_minute` 90 → **180 天**（NFR-10）。
- **理由**：① 体积从「每请求数十 KB 起」降到「每请求 < 512 B」，量级差 2~3 个数量级；② 隐私与密钥泄漏面直接消失——不是脱敏做得更好，而是**根本没有可泄漏的数据**；③ 保留 80% 以上的排查判断力：上下文超长、图片体积、工具定义、长对话历史这几类最常见问题都能从画像看出来（NR-28 已量化残余风险）。
- **代价 / 风险**：**「输出内容异常」类问题不可复现**（NR-28，12 中）；日志详情页能力显著弱于旧系统 `LogDetailPanel.vue`（724 行，能渲染消息 / tool call / 思考过程）——这是**有意识的主动放弃**，记录在 [12 文档](./12-信息架构对照与原项目经验继承.md) 的「刻意偏离」清单。
- **被否决**：
  - 「默认关 + 可开启」：保留了逃生口，等于把决策权交给出问题时的自己，而那时最不理性。
  - 「开启时截断 + 脱敏」：截断会破坏上下文（排障需要完整），脱敏会漏（密钥形态无穷），且存储成本仍在。
  - 「加密后存正文」：体积没解决，密钥管理又多一层，仅换了风险形态。
  - 「完全不存任何派生信息」：等于放弃排障，把 NR-28 从 12 中推到不可接受。
- **演进触发条件（写死）**：「确需复现内容类问题且现有画像无法支撑」或「接入需要审计留存的正规客户」→ 走变更评估，按**独立审计通道**设计（单独加密存储、独立保留期、独立访问控制），**不得**直接打开主链路开关。

---

### ADR-018 · 密钥不做静态加密（明文存储），脱敏与出口管控保持不放松

- **状态**：Accepted（2026-11-06，需求方「其实密钥不加密都可以，本身就是自己用」）｜**Amends FR-03 / NFR-02**
- **背景**：原设计要求上游 Key 静态加密，主密钥来自环境变量或 OS keyring。实际落地时遇到三个事实：① 目标是 Windows，**无系统级 keyring**（Windows Credential Manager 需原生依赖，且单人项目不引入）；② 演变下去只能是"密钥放环境变量/配置文件"——那等于把锁和钥匙放同一个抽屉；③ 单人自用场景下，攻击者要能读 `.env`，就已经能以同样权限读 `master.key`，加密**在这条威胁模型下不提供任何额外保护**。
- **决策**：
  1. **明文存储**，列名 `secret_plain`（原 `secret_ciphertext` 改名）。**列名必须诚实**——存明文却叫密文，会让后来者以为"已加密，可以放心"，这是比不加密更糟的状态。
  2. **脱敏一条不放松**：`maskSecret`（列表只给前缀 + 末 4 位）、`redactText` / `redactDeep`（日志/导出/错误体兜底）、`containsPlaintextSecret`（CI 与测试的判据）。
  3. **出口管控用 CI 静态断言锁死**：`packages/api|admin|app|protocols|upstream` 的源码中不得出现 `secret_plain` / `secretPlain`；明文只能经 `storage.pickActiveKey()` 单点取出，且调用点必须紧邻上游投递。
  4. **候选结构不带明文**：`RoutingCandidate` 刻意不含该字段，缩小扩散面（有专项断言）。
- **理由**：① **去掉的是无效防护**，不是有效防护——在没有 keyring 的平台上，"加密"退化为"同目录放钥匙"；② 换来的是**实现与排障都更简单**：不需要主密钥生命周期、不需要"忘了主密钥怎么办"的恢复流程；③ 保留的那部分（脱敏 + 出口管控）恰好是**真正会发生**的泄漏路径（截图、导出备份、贴报错、日志被 grep）。
- **代价 / 风险**：
  - **数据库文件被复制即密钥全失**。已登记为已知风险（NR-29）；缓解靠磁盘加密与目录权限，不靠应用层。
  - 备份、`pg_dump`、云同步目录等任何把库文件带出去的动作都会扩散密钥 → 文档明确要求「库文件按密钥对待」。
  - **此决策只对单人自用成立**。一旦引入第二人使用或部署到共享主机，必须重新评估。
- **被否决**：
  - 「自己实现 AES + 环境变量主密钥」：主密钥与被加密数据在同一信任域，**只增加代码不增加安全**，还引入"密钥丢了数据全废"的运维风险。
  - 「用 Windows DPAPI」：需原生模块；且 DPAPI 绑定当前用户，一旦换机器/换账户就解不开，对"备份恢复"场景是硬伤。
  - 「只存前 4 后 4 位，中段不存」：**上游调用需要完整密钥**，存不了中段就没法转发——这条根本不成立，不是取舍问题。
- **演进触发条件（写死）**：出现下列任一情形 → 走变更评估，按"密钥托管"重新设计（引入 OS keyring 或外部 secret manager，并配套轮换与恢复流程）：
  1. 除本人外有第二人使用本网关；
  2. 数据库迁移到共享主机 / 托管 PG / 团队环境；
  3. 需要把配置备份放进云同步或代码仓库；
  4. 接入任何需要合规审计的第三方。

---

| 维度 | AIProvider（旧） | AIRouter（新，v2.2） |
|---|---|---|
| 语言 / 框架 | Python + FastAPI + Uvicorn | Node.js 22 LTS + TypeScript + Fastify 5 |
| 形态 | PyInstaller exe + 系统托盘 + PWA | 纯 Web 服务端 + 浏览器 SPA（Node 运行时 + 容器） |
| 边界 | 管理面零鉴权、`start.sh` 绑 `0.0.0.0`；数据面可匿名 | 仅 `127.0.0.1` 绑定 + 跨站写防护；数据面单一 Bearer Key 强制校验；无账号 |
| 密钥 | DB 明文、接口**也**明文、`.env` 入仓 | **明文存储（D-17，主动决策）**，但：接口只给掩码、日志导出错误体全脱敏、明文列禁入业务层（CI 断言）、库文件按密钥对待；`.env` 已 gitignore |
| 数据层 | SQLite 单进程、30 迁移、3 套时间口径 | PostgreSQL + Drizzle、迁移重设计、单一 UTC |
| 计数 | SELECT→运算→UPDATE | PG `ON CONFLICT DO UPDATE` 原子递增 |
| 标识 | `key_id` 自增主键 / 逻辑序号双体系 | 单一 `key_pk` |
| 状态 | 内存熔断 / 滑动窗口（单进程假设） | 显式状态对象 + 同步置位闸门，多实例可外置 |
| 流式 | 空流响应开始后才报错 | 首 chunk 前置探测 + 前置 fallback + 取消传播 |
| 工程治理 | 无 lockfile / 源码与产物三方不一致 | lockfile + SBOM + CI 门禁 + 工作区干净校验 |
| 文档 | 10 余处漂移、16k 行历史归档 | `docs/` 单一事实源 + ADR |
| 扩展能力 | 无插件体系；模型清单手工维护（16 条 `supplier_models`） | 自研 Node 原生插件（默认全停 + 权限清单 + 显式授权）+ 模型目录自动刷新（仅拉已校验供应商、只读于选路） |
| 订阅计量 | 无订阅型上游 | `usage_mode` 三态，`estimated` / `unknown` 不与精确值混算 |

---

> **合规声明**：原创撰写，不抄袭、不侵权、不踩红线。本方案为产品设计参考，具体实施请结合公司合规与法务要求确认。
> 专项提示：技术选型请以官方文档与项目 lockfile 复核（Fastify / Node / Drizzle 版本不锁定小版本），并结合公司安全规范与依赖供应链治理要求确认。
