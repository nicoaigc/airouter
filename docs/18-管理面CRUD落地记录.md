# 18 · 管理面 CRUD 落地记录（M1-P1）

> 日期：2026-11-06｜范围：FR-04（供应商/账户/多 Key）、FR-05（别名与映射）、供应商类型、客户端 Key
> 结论：**`/api/v1/admin/*` 从「全部 501 占位」变成真实可用**，24 个端点接通真实数据库。
> 用例：146 → **215**（+69）；`tsc` / `eslint` / 四道静态门禁 / 原型三套校验全绿。

---

## 1. 做了什么

### 1.1 新增的端点（24 个）

| 域 | 端点 | 说明 |
|---|---|---|
| 供应商账户 | `GET/POST /suppliers`、`GET/PATCH/DELETE /suppliers/:id` | 列表带 active Key 数 |
| | `POST /suppliers/:id/enable`、`/disable` | 启停独立成端点 |
| 上游 Key | `GET/POST /suppliers/:id/keys` | 列表只给掩码 |
| | `PATCH/DELETE /keys/:id`、`POST /keys/:id/enable`、`/disable` | 更新不接受 secret |
| 别名 | `GET/POST /aliases`、`DELETE /aliases/:alias` | |
| | `POST /aliases/:alias/enable`、`/disable` | 别名级 kill switch |
| 绑定 | `GET/POST /aliases/:alias/bindings` | |
| | `POST /aliases/:alias/bindings/reorder` | 整租重排 |
| | `PATCH/DELETE /bindings/:id`、`POST /bindings/:id/enable`、`/disable` | |
| 客户端 Key | `GET/POST /client-keys` | 明文只在创建响应出现一次 |
| | `POST /client-keys/:id/enable`、`/disable`、`DELETE /client-keys/:id` | |
| 供应商类型 | `GET /provider-types`、`PUT /provider-types` | |
| | `PATCH/DELETE /provider-types/:key` | 内置类型不可删 |

### 1.2 分层

```
api/routes  (packages/api/src/admin-routes.ts)   只做：取库、转发、错误码映射
    ↓
admin       (packages/admin/src/)                业务：校验、编排、留痕
    ├─ suppliers.ts  账户与上游 Key
    ├─ routing.ts    别名与绑定
    └─ keys.ts       客户端 Key 与供应商类型
    ↓
storage     (packages/storage/src/admin-repo.ts) 唯一触碰 secret_plain 的地方
```

依赖方向 `api → admin → storage`，由 `check:packages` 新增三条断言守护（此前只防反向，没有正向断言）。

---

## 2. 三个值得记下来的设计决定

### 2.1 `PATCH` 不接受 secret —— 轮换是独立动作

如果把 `secret` 放进 PATCH 的可选字段，那么「只改别名的 PATCH」在语义上等于「把密钥改成 undefined」。真实事故就是这样发生的：前端漏传一个字段，密钥被清空，直到上游全量 401 才发现。

所以：**新增 Key 走 POST，更新只改元数据**。轮换流程是「先加新的 → 停用旧的 → 删掉旧的」，每一步都能单独回滚。

### 2.2 删掉最后一个绑定 → 允许，且不补默认

PRD FR-05 的验收条件写的是「请求该别名返回明确的 404 模型不存在」。

本层**不做**「至少留一个绑定」的隐式约束，也不在删除时补一条默认绑定。原因：补默认会让 404 变成静默换路——请求成功了，但打到了别的地方，这比报错难查得多。空数组就是空数组，404 由数据面如实返回。

### 2.3 重排用「整租下发」而不是受控指令

原型 P5 是拖动排序。如果用「上移一位 / 下移一位」这类增量指令，一次跨多位的拖动要发一串请求，中途失败就错位，且无法回滚。

改成传完整 id 数组、服务端按数组下标重写 `priority`（10/20/30…）：
- 一次拖动 = 一个原子请求
- 放错的 id 直接 400，而不是静默忽略（静默忽略会让前端以为排序成功）
- 不在数组里的绑定保持原 priority —— 避免「只调了前三个」变成「后两个被降级」这种隐性副作用

`binding_pk` 不做删了重建，因为它被 `request_logs` / 统计引用，重建会断掉历史用量的归属链。

---

## 3. 抓到的 4 个真实缺陷

这轮验证方式和之前不同：**先写 inject 测试，再启动真实 socket 跑一遍**。差别不是形式主义——下面第 3、4 条只有真实 socket 才暴露。

### ① `listClientKeys` 无限自我递归 → 500（栈溢出）

```
export async function listClientKeys(db) { return listClientKeys(db); }   // ← 调用自己
```

原因是重命名时把内部调用一起替换了。**tsc 完全不报错**（签名合法、返回类型兼容），运行时 `RangeError: Maximum call stack size exceeded`，前端只看到 500 `internal_error`。

这类缺陷只有「真的发一次请求」才能发现。已修正并加注释说明为什么必须是 `repoListClientKeys`。

### ② 动作型端点与 DELETE 被 400 拦住

Fastify 默认对「`Content-Type: application/json` + 空 body」抛 400。后果：
- `DELETE /keys/{id}` 本来不需要 body，调用方却被迫传 `{}`
- `POST /suppliers/{id}/disable` 同理，动作本身没有参数

更糟的是**报错指向错的地方**：说「body 不能为空」，而真正的问题是「这个端点不需要 body」。使用者会去补 body，而不是意识到端点设计如此。

修法：加 `application/json` content-type parser，空 body 归一为 `undefined`。**安全性没有降低**——`X-Airouter-Local` 与 `application/json` 两个要求一个没减，跨站请求照样 403。需要 body 的端点仍由 zod 报「name required」，只是不再报在传输层。

### ③ `fetch` 测不出 `Host` 校验 —— 测试工具的限制被误当成代码缺陷

第一轮端到端用 `fetch` 发 `host: 'evil.example'`，返回 **200**，看起来像「边界校验漏了」。

实际是 **undici 把 `host` 放在 forbidden header 名单里，直接忽略该字段**。服务端收到的仍是真实的本机 Host，所以正确地放行了。

换成 `node:http` 直连后：伪造 Host → **403**，本机 → 200，localhost → 200。**代码本来就是对的，是测试工具撒了谎。**

这条值得单独记：如果一个断言反复「失败」，先怀疑断言工具，再怀疑代码。否则很容易去「修」一段本来正确的代码，把真问题掩盖掉。

### ④ `check:packages` 抓到我把测试放错了包

我最初把 admin 的业务测试放在 `packages/storage/test/`，为了让它能 import admin，就给 storage 加了 `devDependencies: @airouter/admin`。

门禁直接失败：`storage 的 devDependency 反向依赖了 admin`。

**这是上一轮刚补的规则立刻生效的实例**——上一轮发现门禁只看 `dependencies`、不看 `devDependencies` 时补了这条，这一轮就拦住了一次真实的架构污染。测试移回 `packages/admin/test/` 后通过。

---

## 4. 明文密钥的出口审计

D-17 决定不加密，所以「明文不能出网」这条防线只能靠结构保证。本轮的落点：

| 防线 | 位置 | 断言 |
|---|---|---|
| 视图结构里没有明文字段 | `admin-repo.toKeyView()` | 类型上写不出 `secret` |
| 明文只经一个函数取出 | `pickSecretForDelivery()` | 函数名写明用途，调用点可审计 |
| 源码不得出现明文列 | `check:boundary` | api/admin/app/protocols/upstream 全扫 |
| 列表响应不含明文 | `admin-http.test.ts` | 断言响应体不含明文片段与 `secret_plain` 字段名 |
| 留痕不含明文 | `admin-crud.test.ts` | `operation_traces` 序列化后不含密钥 |

客户端 Key 更进一步：**库里只存 SHA-256，明文仅创建响应出现一次**，且响应带 `Cache-Control: no-store`。这不是「要不要加密」的选择题——它只需比对，哈希是唯一正确答案。

---

## 5. 明确没做到

- **没有前端页面**。12 页原型里的 P3/P5/P8 仍是静态稿，本轮只做后端 API。前端按 `docs/15` 的交互口径实现。
- **没有鉴权**。设计如此（ADR-014：无账号，仅本机边界）。任何能登入本机的人都能调管理面——这是接受的前提。
- **没有分页**。所有列表接口一次返回全量。单人规模下（原型基准 5 账户 / 11 Key）够用；上万条 `request_logs` 时日志接口必须分页，属 M2。
- **没有并发测试**。`reorderBindings` 的 30 次循环更新不是原子的，并发重排同一别名可能交错。PGlite 单连接测不出来，需要真 PG（同 RV-24 的遗留边界）。
- **没有导入导出（FR-06）**。dry-run 预览与冲突检测是独立一块，未开始。
- **数据面 `POST /v1/chat/completions` 仍 404**。这是下一步。

---

## 6. 下一步

按依赖顺序，接下来是数据面主链路：

1. `POST /v1/chat/completions` + `/anthropic/v1/messages`（路由 + 客户端 Key 校验）
2. 选路 → fallback → 原子计数（`routing-repo` / `stats-repo` 已就绪，缺编排）
3. 上游投递（`upstream` 包的 SSRF 双重校验与出站策略目前仍是 M0 占位）
4. 日志写入（`request_logs` / `request_stats_minute`）
5. 前端按 `docs/15` 实现

---

> **合规声明**：原创撰写，不抄袭、不侵权、不踩红线。本文为工程实现记录，具体实施请结合公司合规与法务要求确认。
