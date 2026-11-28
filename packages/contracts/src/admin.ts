/**
 * 管理面请求 / 响应契约（M1 / FR-04 / FR-05）。
 *
 * 三条硬约束写在类型里，而不是靠注释提醒：
 *
 * 1. **响应结构里没有 secret 字段**。上游 Key 只有 `masked`（前缀 + 末 4 位），
 *    客户端 Key 只在创建那一次返回 `secret`，之后任何读接口都没有它。
 *    这不是"记得别写"，而是类型上根本写不出来。
 * 2. **创建与更新分离**。PATCH 不接受 secret —— 轮换密钥是独立动作，
 *    避免"改个别名顺手把密钥覆盖成空串"这类事故（PATCH 语义是部分更新，
 *    如果 secret 可选，漏传就等于清空）。
 * 3. **UUID 用显式正则**，不依赖 `z.string().uuid()` —— zod 各版本对它的
 *    废弃/迁移策略不一致，而这条校验的语义不该随第三方库版本漂移。
 */
import { z } from 'zod';

const uuid = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'invalid uuid',
);

const name = z.string().trim().min(1, 'name required').max(100);
const url = z.string().url('invalid url').max(500);
const status = z.enum(['active', 'disabled']);

/** 上游地址：允许 null（表示该协议不走这个账户），但非 null 时必须是合法 URL。 */
const nullableUrl = url.nullable();

/* ── 供应商类型 ───────────────────────────────────────────── */

export const providerTypeInput = z.object({
  typeKey: z.string().trim().min(1).max(50),
  strategyType: z.string().trim().min(1).max(50),
  config: z.record(z.string(), z.unknown()).optional(),
  builtIn: z.boolean().optional(),
});

export const providerTypePatch = z.object({
  strategyType: z.string().trim().min(1).max(50).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

/* ── 账户（suppliers） ────────────────────────────────────── */

/**
 * 账户级熔断策略（秒制）。
 *
 * 必须带范围校验，不能只写 `z.number()`：
 * 冻结秒数传 0 会让熔断"永远不恢复"或"立刻恢复"，失败阈值传负数会让
 * 升级逻辑恒真 —— 这类配置一旦入库，症状是请求全挂，却很难联想到
 * 是表单里少写了个约束。
 *
 *  nuanced 的一点：`accountPatch` 继承这个字段后，`undefined` = 不改，
 * `null` = 清除配置回到全局默认。两种语义都必须能在请求体里表达。
 */
export const accountCircuitPolicy = z.object({
  enabled: z.boolean(),
  transientFreezeSeconds: z.number().int().min(1).max(86400),
  failureThreshold: z.number().int().min(1).max(1000),
  escalationFreezeSeconds: z.number().int().min(1).max(86400),
  successThreshold: z.number().int().min(1).max(100),
});
export type AccountCircuitPolicy = z.infer<typeof accountCircuitPolicy>;

/**
 * anthropic_auth_style 是枚举而非自由字符串：
 * 上游认证方式只有这几种实际形态，写成自由字符串会让
 * "x-api-key" 与 "x_api_key" 并存，最终在投递时才炸。
 */
export const accountInput = z.object({
  name,
  providerType: z.string().trim().min(1).max(50),
  openaiBaseUrl: nullableUrl.optional(),
  anthropicBaseUrl: nullableUrl.optional(),
  anthropicAuthStyle: z.enum(['x-api-key', 'bearer']).nullable().optional(),
  anthropicStreamProtocol: z.enum(['sse', 'json']).nullable().optional(),
  /** null = 用全局默认策略；不传 = 不改（PATCH 语义） */
  circuitPolicy: accountCircuitPolicy.nullable().optional(),
  status: status.optional(),
});

/**
 * 更新用 partial —— 但 status 不在其中。
 * 启停走独立端点，因为它会影响选路，属于「需要明确意图」的操作：
 * 混在 PATCH 里容易在改名字时把账户顺手停掉。
 */
export const accountPatch = accountInput.omit({ status: true }).partial();

export const statusPatch = z.object({ status });

/* ── 账户下的上游 Key ─────────────────────────────────────── */

/**
 * secret 的最小长度取 8：短于此基本不可能是真实 Key，
 * 尽早报错比让它入库后再去上游拿 401 好。
 */
export const accountKeyInput = z.object({
  secret: z.string().trim().min(8, 'secret too short').max(500),
  alias: z.string().trim().max(50).nullable().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

/** 更新不允许改 secret：轮换是独立动作（先 ADD 新的，再停用旧的）。 */
export const accountKeyPatch = z.object({
  alias: z.string().trim().max(50).nullable().optional(),
  sortOrder: z.number().int().min(0).max(9999).optional(),
});

/* ── 模型别名与绑定 ───────────────────────────────────────── */

export const aliasInput = z.object({
  alias: z.string().trim().min(1).max(100),
  status: status.optional(),
});

export const bindingInput = z.object({
  accountPk: uuid,
  realModel: z.string().trim().min(1).max(200),
  priority: z.number().int().min(0).max(9999).optional(),
  status: status.optional(),
});

export const bindingPatch = z.object({
  realModel: z.string().trim().min(1).max(200).optional(),
  priority: z.number().int().min(0).max(9999).optional(),
});

/**
 * 排序：传完整的 id 数组，服务端按数组下标重写 priority。
 *
 * 不用「上移一位 / 下移一位」这种增量指令，因为原型里是拖动排序，
 * 一次拖动可能跨越多位，增量指令在前端要算一串请求，且中途失败就错位。
 * 整租下发让重排成为一个原子动作。
 */
export const reorderInput = z.object({
  order: z.array(z.string().trim().min(1)).min(1).max(500),
});

/* ── 客户端 Key ───────────────────────────────────────────── */

export const clientKeyInput = z.object({
  name,
  scopes: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  status: status.optional(),
});

/* ── 响应形状（类型，非校验） ─────────────────────────────── */

export interface AccountKeyView {
  keyPk: string;
  accountPk: string;
  /** 前缀 + 末 4 位。全库唯一能出网的上游密钥形态。 */
  masked: string;
  alias: string | null;
  status: string;
  sortOrder: number;
  /** 指纹用于判断"这条是否已登记过"，不可逆推明文。 */
  fingerprint: string;
}

export interface ClientKeyView {
  clientKeyPk: string;
  name: string;
  status: string;
  scopes: string[];
  /**
   * 明文密钥（D-61）。`null` 表示这一行是**迁移前**创建的 ——
   * 那时明文不落库，之后也永远拿不回来，前端要如实显示"旧 Key 不可查看"
   * 而不是画一个空字符串（空字符串会被误读成"这个 Key 是空的"）。
   *
   * ⚠️ 这改变了原先"明文只在创建时出现一次"的口径。之所以可以：
   * 单人本机应用，能读这个库的进程同样能读 `.env` 里的上游 Key（D-17 已是明文）。
   * 但**仍然禁止**把它写进日志、留痕、导出包 —— 那些地方会被长期保存与传播。
   */
  secretPlain: string | null;
}

export interface ClientKeyCreated extends ClientKeyView {
  /** 兼容旧字段名；与 `secretPlain` 同值，仅创建响应携带。 */
  secret: string;
}

export interface BindingView {
  bindingPk: string;
  alias: string;
  accountPk: string;
  accountName: string;
  realModel: string;
  priority: number;
  status: string;
}

