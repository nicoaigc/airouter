/**
 * 领域端口（M0 只定义契约，不实现）。
 * core 不依赖 HTTP / DB / 任何其它 workspace 包，依赖方向由 check:packages 守护。
 */
export type CandidateStatus = 'active' | 'disabled' | 'quota_exhausted' | 'circuit_open';

/** 统一 key_pk：废除旧系统「0 基逻辑序号」与「自增主键」两套编号（ADR-006）。 */
export interface KeyCandidate {
  keyPk: string;
  accountPk: string;
  realModel: string;
  status: CandidateStatus;
  pluginId: string | null;
}

export interface RouteRequest {
  alias: string;
  traceId: string;
  atUtc: Date;
}

export interface RoutingStrategy {
  order(candidates: KeyCandidate[]): KeyCandidate[];
}

/** FR-26 计量三态：estimated / unknown 不与精确值混算。 */
export type UsageMode = 'native' | 'estimated' | 'unknown';

export * from './secret';
export * from './route';
export * from './circuit-state';
export * from './circuit';
export * from './strategy';
export * from './rr-cursor';
export * from './inflight';
export * from './rate-limit';
export * from './idempotency';
export * from './alerts';
