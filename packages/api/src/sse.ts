/**
 * M0 spike 样本（NR-20）：reply.hijack() 会绕过 onSend，
 * 终态日志必须在 raw 的 close 事件兜底，且「有且仅有 1 条」。
 * M1 起由统一 SseWriter 封装，禁止各 handler 直接操作 reply.raw。
 */
export type TerminalStatus = 'ok' | 'client_aborted' | 'upstream_error';

export interface SseTerminalState {
  traceId: string;
  status: TerminalStatus;
  chunks: number;
}

export interface SseLifecycle {
  noteChunk(): void;
  settle(status: TerminalStatus): boolean;
  attach(raw: { on(event: string, cb: () => void): void }): void;
  state(): { chunks: number; terminalWrites: number; settled: boolean };
}

export function createSseLifecycle(opts: {
  traceId: string;
  onTerminal: (state: SseTerminalState) => void;
}): SseLifecycle {
  let chunks = 0;
  let terminalWrites = 0;
  let settled = false;

  const api: SseLifecycle = {
    noteChunk() { chunks += 1; },
    settle(status) {
      if (settled) return false;
      settled = true;
      terminalWrites += 1;
      opts.onTerminal({ traceId: opts.traceId, status, chunks });
      return true;
    },
    attach(raw) {
      raw.on('close', () => { api.settle('client_aborted'); });
    },
    state() { return { chunks, terminalWrites, settled }; },
  };
  return api;
}
