import { describe, it, expect, vi } from 'vitest';
import { createSseLifecycle, type SseTerminalState } from '@airouter/api';

describe('NR-20 hijack() close 兜底计量（M0 spike 样本）', () => {
  it('客户端断开触发 close 时，终态日志有且仅有 1 条', () => {
    const writes: SseTerminalState[] = [];
    const lifecycle = createSseLifecycle({
      traceId: 't-1',
      onTerminal: (s) => writes.push(s),
    });
    const handlers = new Map<string, () => void>();
    lifecycle.attach({ on: (ev, cb) => handlers.set(ev, cb) });

    lifecycle.noteChunk();
    lifecycle.noteChunk();
    handlers.get('close')?.();
    expect(lifecycle.settle('upstream_error')).toBe(false);
    expect(lifecycle.state().terminalWrites).toBe(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ traceId: 't-1', status: 'client_aborted', chunks: 2 });
  });

  it('正常结束时 onSend 被绕过，仍由 lifecycle 落终态', () => {
    const onTerminal = vi.fn();
    const lifecycle = createSseLifecycle({ traceId: 't-2', onTerminal });
    expect(lifecycle.settle('ok')).toBe(true);
    expect(lifecycle.settle('ok')).toBe(false);
    expect(onTerminal).toHaveBeenCalledTimes(1);
  });
});
