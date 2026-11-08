/**
 * undici 出站与 SSRF 校验端口（NFR-13 双重校验、NFR-18 目的地派生）。
 *
 * 分层：
 *   ssrf.ts  —— 静态判定（协议 / 内网字面量 / URL 内嵌凭据），保存与出站都要过
 *   fetch.ts —— 真实投递（超时 / 重试 / 限长 / 不跟随重定向）
 *
 * 为什么拆两个文件：静态判定是纯函数，可以脱离网络单测；
 * 投递需要注入 fetch 桩。混在一起会让「校验是否正确」这件事
 * 必须依赖网络环境才能验证，那类测试最终都会被跳过。
 */
export * from './ssrf';
export * from './dns-guard';
export * from './fetch';
export * from './stream';

export interface UpstreamTarget {
  accountPk: string;
  baseUrl: string;
  protocol: 'openai_chat' | 'anthropic_messages';
}

export interface OutboundPolicy {
  timeoutMs: number;
  maxResponseBytes: number;
  allowedPath: '/v1/models' | '/v1/chat/completions' | '/v1/messages';
}

/**
 * 目录刷新用的策略（轻量 GET，5s 上限）。
 * 推理请求另有默认值（30s），见 fetch.ts 的 DEFAULT_TIMEOUT_MS ——
 * 两者不能共用同一个数字，否则要么刷目录太慢，要么推理被误判成超时。
 */
export const CATALOG_OUTBOUND_POLICY: OutboundPolicy = {
  timeoutMs: 5000,
  maxResponseBytes: 1_000_000,
  allowedPath: '/v1/models',
};

/** 兼容 M0 的旧名，避免已有引用断裂 */
export const M0_DEFAULT_OUTBOUND_POLICY = CATALOG_OUTBOUND_POLICY;
