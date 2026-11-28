/**
 * 数据面（OpenAI 兼容入口）的对外契约：进来的请求体 + 注入的依赖。
 *
 * ── 为什么单独一个文件 ──
 * 两者都是"这个入口的契约"，与任何一条路由的实现无关。留在
 * `chat-routes.ts` 里时它们占了近百行，而路由文件有 800 行上限
 * （`check:lines`）—— 抽出来是为了让**逻辑**留在文件里，
 * 而不是让类型把逻辑挤出去。
 *
 * 依赖全部可注入（database / deliver / openStream / breaker / clock…）
 * 是刻意的：路由层的行为要能在没有数据库、没有网络的情况下被测到。
 */
import type {
  CircuitBreaker,
  IdempotencyCache,
  InflightTracker,
  RateLimiter,
  RouteOrdering,
  RoundRobinCursor,
} from '@airouter/core';
import type { RuntimePluginRegistry } from '@airouter/plugins';
import type { Database } from '@airouter/storage';
import type { deliver, StreamOpenOptions, StreamOpenResult } from '@airouter/upstream';

/**
 * 请求体形状。
 *
 * 刻意不用严格 zod schema：OpenAI 请求体的扩展字段极多
 * （tools / response_format / logprobs / reasoning_effort…），
 * 严格校验会把合法请求判成非法。这里只声明路由必需的字段，
 * 其余通过索引签名透传 —— 「网关不该比上游更挑剔」。
 *
 * 这条约束很容易被"顺手加强"破坏，所以下面 `validateChatBody`
 * 的注释里也重复了一遍：加字段不是问题的来源，加**必填校验**才是。
 */
export interface ChatBody {
  model?: string;
  messages?: unknown[];
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  [k: string]: unknown;
}

/**
 * 请求体校验。返回错误消息字符串，null 表示通过。
 *
 * 只查两件事：有没有 model、messages 是不是非空数组。
 * 其余一律交给上游判断 —— 上游比我们更清楚自己支持什么。
 */
export function validateChatBody(body: ChatBody): string | null {
  if (typeof body.model !== 'string' || !body.model.trim()) return 'model is required';
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return 'messages must be a non-empty array';
  }
  return null;
}

export interface DataPlaneOptions {
  database: Database;
  /** 注入点：测试里替换成桩，生产用真实 deliver */
  deliverImpl?: typeof deliver;
  /** 注入点：流式打开（含首 chunk 探测）。测试用桩替换。 */
  openStreamImpl?: (o: StreamOpenOptions) => Promise<StreamOpenResult>;
  /** 允许注入时钟，便于断言日志时间 */
  now?: () => Date;
  /** 选路策略，默认按 priority（主备语义） */
  strategy?: RouteOrdering;
  /** 熔断器，默认按 (key_pk, real_model) 维度新建一个 */
  breaker?: CircuitBreaker;
  /** round_robin 游标；不传则每个 handler 各自新建（测试隔离用） */
  rrCursor?: RoundRobinCursor;
  /**
   * 运行时插件注册表（D-31）。不传表示"这个构建没装配运行时插件"，
   * 于是所有 `plugin:<id>` 账户的候选会在投递时明确报 `plugin_not_loaded`，
   * 而不是拿着过期 token 去撞上游。
   */
  runtimePlugins?: RuntimePluginRegistry;
  /**
   * 数据面说 OpenAI **Responses** 的插件 id（D-58）。
   *
   * 不传 = 一个都不桥接，行为与改动前完全一致。只对**显式点名**的插件
   * 生效：说 Responses 的通道其 baseURL 未必带 `responses` 字样，
   * 自动探测会误判，而误判把正常 chat 通道改坏的代价远大于多配一行。
   */
  responsesChannels?: ReadonlySet<string>;
  /**
   * 在途计数（least_conn 的度量基础）；不传则每个 handler 各自新建。
   *
   * 生产入口必须与 Anthropic 侧共用同一个实例 —— 两条协议打的是同一批 Key。
   */
  inflight?: InflightTracker;
  /** 每个 Key 的配额配置；不传表示不限制 */
  quota?: { windowSeconds: number; maxRequests: number };
  /**
   * 限流器（FR-13）。不传则不限流 —— 但**生产入口必须传**，
   * 否则"配了策略却不生效"会让人以为限流坏了。
   */
  limiter?: RateLimiter;
  /**
   * 幂等缓存（FR-22）。不传则不启用幂等。
   */
  idempotency?: IdempotencyCache;
}
