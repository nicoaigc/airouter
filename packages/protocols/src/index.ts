/**
 * OpenAI Chat ↔ Anthropic Messages 双向转换（FR-08）。
 *
 * 四条链路，两个文件：
 *
 *   客户端       上游         实现位置
 *   ──────────────────────────────────────────
 *   OpenAI   →  Anthropic    convert.ts
 *   Anthropic →  OpenAI       inbound.ts
 *   同协议                  直通，不转换
 *
 * 实现与未实现的范围在各自文件顶部逐条列清 ——
 * 转换层最危险的不是"不支持某字段"，而是"静默丢掉某字段"。
 */
export * from './convert';
export * from './inbound';
export * from './responses';

export type ProtocolMode = 'openai_chat' | 'anthropic_messages';

export interface ConversionEnvelope<T> {
  mode: ProtocolMode;
  converterVersion: string;
  payload: T;
}
