export interface HealthPayload {
  status: 'ok';
}

export interface ReadyPayload {
  status: 'ready' | 'degraded';
  checks: Record<string, string>;
}
