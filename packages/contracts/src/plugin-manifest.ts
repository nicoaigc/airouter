import { z } from 'zod';

/** FR-23：permissions 为必填，缺字段即拒绝加载，不降级放行。 */
export const pluginPermissionSchema = z.object({
  readablePaths: z.array(z.string().min(1)).default([]),
  allowedOutboundHosts: z.array(z.string().min(1)).default([]),
  mayDecryptSecrets: z.boolean().default(false),
  mayReadSystemCredentials: z.boolean().default(false),
});

export const pluginProtocolSchema = z.enum(['openai_chat', 'anthropic_messages']);

/**
 * 订阅型插件的声明式配置（FR-24）。
 *
 * 为什么放在清单里而不是让插件带代码：清单是使用者启用前能**读**的东西。
 * "它会读哪个文件、发到哪个域名"必须能被一眼看清 ——
 * 让插件用代码自己拼，等于要求使用者去审计代码才能放心启用。
 */
export const subscriptionConfigSchema = z.object({
  credentialPath: z.string().min(1),
  credentialSource: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('raw_text') }),
    z.object({ kind: z.literal('json_field'), fieldPath: z.string().min(1) }),
  ]),
  baseUrl: z.string().url(),
  protocol: pluginProtocolSchema,
  authStyle: z.enum(['bearer', 'x-api-key']),
  models: z.array(z.object({
    id: z.string().min(1),
    displayName: z.string().optional(),
  })).min(1),
});

/**
 * 运行时插件声明（D-30）。
 *
 * ── 这是对 D-11「不执行代码」的一次**显式放宽**，必须留下知情同意的痕迹 ──
 * 声明式清单能表达"读哪个文件、发到哪个域名"，但表达不了**逻辑**：
 *  - OAuth 授权码流程（跳浏览器、回调换 token）
 *  - access token 过期后用 refresh token 续期（且旧 refresh 立即失效）
 *  - 请求头/请求体的运行时改写（官方客户端指纹、模型名映射）
 *
 * magpie / OpenCode 生态的插件全都是可执行 JS，靠 JSON 无法复刻。
 * 所以这里开一个口子，但把它做成**四道闸门**，而不是"装上就跑"：
 *
 *  ① `entry` 必须在插件目录**内部**（不允许 `../../../etc/passwd`）
 *  ② 代码哈希写进清单，**代码一改就必须重新确认**（防止启用后被替换）
 *  ③ 启用时须传 `acknowledgedCode: true`（明确表示已审阅此份代码）
 *  ④ `allowedOutboundHosts` 仍然生效（复用现有域名白名单）
 *
 * 为什么②要写哈希而不是只标记 trusted：`trusted: true` 是静态的，
 * 而插件目录是可写的 —— 启用时审的是 A 版本，之后换成 B 版本，
 * 标记还在，代码已经变了。哈希把"你同意的到底是什么"钉死。
 */
export const runtimeConfigSchema = z.object({
  kind: z.literal('esm'),
  /** 相对插件目录的入口文件，如 `index.mjs` */
  entry: z.string().min(1),
  /**
   * 入口文件的 sha256（十六进制，允许只写前 16 位）。
   *
   * 留空表示"尚未确认"：加载器会算出实际哈希并**拒绝启用**，
   * 提示使用者把该值填进清单。这是刻意的摩擦 ——
   * 让人必须看一眼代码才能启用。
   */
  sha256: z.string().min(16).optional(),
  /**
   * 插件要注册的 provider id 列表。
   *
   * 必须声明在清单里，而不是让插件自己决定：启用前使用者应当能读到
   * "它会往我的系统里塞哪几个 provider"。
   */
  providers: z.array(z.string().min(1)).min(1),
  /**
   * 登录方式提示（仅用于管理面展示，不参与执行）。
   *
   * 真实能力由插件代码导出，这里写一遍是为了让使用者**启用前**就知道
   * 它会要求什么（手机号？浏览器授权？），而不是点了启用才被弹窗吓到。
   */
  loginHints: z.array(z.string().min(1)).default([]),
  /**
   * 入口之外的**同目录依赖文件**（D-38 多文件包）。
   *
   * 社区插件常把工具函数拆进兄弟文件：`index.mjs` 里
   * `import ... from "./connector-tools.mjs"`、代码里再
   * `new URL("./matrix-tools.json", import.meta.url)`。
   * 只装 index.mjs 会在 import 阶段直接炸，而界面还显示"安装成功"。
   *
   * 每个依赖都必须钉 sha256，加载器会在 import 之前逐一复核磁盘字节：
   * 否则"授权时审的是入口、运行时偷偷换掉依赖"就是一条绕过闸门的旁路。
   * 文件名严格限定为**同目录**的 .mjs / .json —— 不允许 `..`、不允许子目录，
   * 因为清单里的路径会直接参与 `join(dir, name)`。
   *
   * `default([])` 保证老清单（单文件插件）逐字兼容。
   */
  files: z.array(z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9._-]*\.(?:mjs|json)$/i),
    sha256: z.string().min(16),
  })).max(12).default([]),
});

export const pluginManifestSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  permissions: pluginPermissionSchema,
  protocols: z.array(pluginProtocolSchema).min(1),
  description: z.string().optional(),
  /**
   * 安装来源（D-62）。**从市场装的才会写**，手动上传的文件没有来源可查。
   *
   * ── 为什么必须落进清单而不是只存在库里 ──
   * 更新检查要回答"哪个上游对应这个目录"。目录名（`astudio`）与包名
   * （`@magpie-community/opencode-astudio-auth`）之间的推导规则属于
   * 安装端实现，靠 `idFromPackage` 反查目录是可能的，但那是**用今天的
   * 规则去猜昨天的安装**：规则一旦调整（比如新增一个前缀剥离），
   * 老插件的来源就会被算错，而错的方向是"检查一个不相干的包"。
   *
   * 装的那一刻知道答案，就存下来 —— 这是唯一不需要猜的做法。
   */
  origin: z.object({
    /** 市场包名，如 `@magpie-community/opencode-astudio-auth` */
    package: z.string().regex(/^@magpie-community\/[a-z0-9][a-z0-9._-]{0,80}$/),
    /** 下载通道：npm 有版本号可比，github 只有内容哈希 */
    channel: z.enum(['npm', 'github']).default('npm'),
    /** 安装时的 npm 版本号；github 通道或取不到时为 null */
    npmVersion: z.string().max(64).nullish(),
    /** ISO 时间，仅用于界面显示"装于何时"，不参与判定 */
    installedAt: z.string().max(40).nullish(),
  }).optional(),
  /**
   * 订阅配置。**必须显式声明在这个 schema 里** ——
   * zod 默认会剥掉未声明的字段，踩过一次：
   * 清单 JSON 里有 `subscription`，但 parse 之后它消失了，
   * 于是"配置明明写了却报配置缺失"。
   *
   * 这个坑很隐蔽，因为 parse 本身成功（`ok: true`），
   * 只是数据被静默裁剪 —— 正是那种"看起来对但行为不对"的 bug。
   */
  subscription: subscriptionConfigSchema.optional(),
  /**
   * 运行时（可执行）配置。与 `subscription` **互斥**：
   * 一个插件要么是声明式的，要么是可执行的，不允许两种并存 ——
   * 并存会让"它到底会做什么"变得无法回答。
   */
  runtime: runtimeConfigSchema.optional(),
}).superRefine((m, ctx) => {
  if (m.subscription && m.runtime) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['runtime'],
      message: 'plugin cannot declare both `subscription` and `runtime`; pick one execution model',
    });
  }
  if (!m.subscription && !m.runtime) {
    /**
     * path 指到 `subscription` 而不是留空。
     *
     * 留空会让错误变成 `(root)=custom` —— 校验确实失败了，但**不告诉人哪一项不对**。
     * 这种"拒绝了但说不清原因"的报错在排障时最费时间，而这里明明能给出精确位置。
     */
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['subscription'],
      message: 'plugin must declare either `subscription` (declarative) or `runtime` (executable)',
    });
  }
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginPermissions = z.infer<typeof pluginPermissionSchema>;
export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;
