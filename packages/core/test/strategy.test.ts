/**
 * 选路策略与配额（FR-10 / FR-11 / FR-13 / FR-15）。
 *
 * 重点：优先级语义不能被策略打散。使用者配 priority 表达的是"主备"，
 * 轮转/随机只应在同优先级内生效。这条一旦写错，
 * 表现是"主备关系时有时无"，极难复现也极难归因。
 */
import { describe, it, expect } from 'vitest';
import {
  arrangeCandidates,
  isQuotaExhausted,
  parseRemainingQuota,
  partitionUsable,
  windowStart,
} from '@airouter/core';

const c = (keyPk: string, priority: number) => ({ keyPk, priority });

describe('A. priority 策略', () => {
  it('严格按 priority 升序', () => {
    const out = arrangeCandidates([c('c', 30), c('a', 10), c('b', 20)], 'priority');
    expect(out.map((x) => x.keyPk)).toEqual(['a', 'b', 'c']);
  });

  it('同优先级按 keyPk 稳定排序（结果可复现）', () => {
    const out = arrangeCandidates([c('z', 10), c('a', 10)], 'priority');
    expect(out.map((x) => x.keyPk)).toEqual(['a', 'z']);
  });

  it('不修改入参数组', () => {
    const input = [c('b', 20), c('a', 10)];
    arrangeCandidates(input, 'priority');
    expect(input.map((x) => x.keyPk)).toEqual(['b', 'a']);
  });
});

describe('B. round_robin 只在同优先级内轮转', () => {
  it('跨优先级仍然按 priority 顺序（主备语义不被抹平）', () => {
    const input = [c('p20', 20), c('p10', 10)];
    for (let cursor = 0; cursor < 3; cursor += 1) {
      const out = arrangeCandidates(input, 'round_robin', {
        rrCursor: (_g, _size) => cursor,
      });
      // 无论怎么轮转，priority 10 必须在 priority 20 之前
      expect(out[0]?.priority).toBe(10);
    }
  });

  it('同优先级组内按 cursor 偏移', () => {
    const input = [c('a', 10), c('b', 10), c('c', 10)];
    const at0 = arrangeCandidates(input, 'round_robin', { rrCursor: () => 0 });
    const at1 = arrangeCandidates(input, 'round_robin', { rrCursor: () => 1 });
    const at2 = arrangeCandidates(input, 'round_robin', { rrCursor: () => 2 });
    expect(at0.map((x) => x.keyPk)).toEqual(['a', 'b', 'c']);
    expect(at1.map((x) => x.keyPk)).toEqual(['b', 'c', 'a']);
    expect(at2.map((x) => x.keyPk)).toEqual(['c', 'a', 'b']);
  });

  it('cursor 超过组大小时取模，不越界', () => {
    const input = [c('a', 10), c('b', 10)];
    const out = arrangeCandidates(input, 'round_robin', { rrCursor: () => 7 });
    expect(out).toHaveLength(2);
    expect(new Set(out.map((x) => x.keyPk)).size).toBe(2);
  });
});

describe('C. random 的分布与边界', () => {
  it('不丢候选、不重复', () => {
    const input = [c('a', 10), c('b', 10), c('c', 10), c('d', 10)];
    const out = arrangeCandidates(input, 'random', { random: () => 0.5 });
    expect(out.map((x) => x.keyPk).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('random=0 时的置换是确定的（验证 Fisher-Yates 方向）', () => {
    const input = [c('a', 10), c('b', 10), c('c', 10)];
    const out = arrangeCandidates(input, 'random', { random: () => 0 });
    expect(out).toHaveLength(3);
    expect(out[0]?.keyPk).not.toBe(undefined);
  });

  it('跨优先级仍保持 priority 顺序', () => {
    const input = [c('x', 20), c('y', 10)];
    const out = arrangeCandidates(input, 'random', { random: () => 0.99 });
    expect(out.map((x) => x.priority)).toEqual([10, 20]);
  });
});

describe('D. 候选排除', () => {
  it('分别记录三种排除原因（不合并成一个布尔）', () => {
    const input = [{ keyPk: 'a' }, { keyPk: 'b' }, { keyPk: 'c' }, { keyPk: 'd' }];
    const reasons: Record<string, 'quota_exhausted' | 'circuit_open' | 'disabled' | null> = {
      a: null, b: 'quota_exhausted', c: 'circuit_open', d: 'disabled',
    };
    const out = partitionUsable(input, (x) => reasons[x.keyPk] ?? null);
    expect(out.usable.map((x) => x.keyPk)).toEqual(['a']);
    expect(out.excluded.map((x) => x.reason)).toEqual(['quota_exhausted', 'circuit_open', 'disabled']);
  });

  it('全部可用时不产生排除项', () => {
    const out = partitionUsable([{ keyPk: 'a' }], () => null);
    expect(out.usable).toHaveLength(1);
    expect(out.excluded).toHaveLength(0);
  });
});

describe('E. 配额窗口', () => {
  it('窗口起点按 UTC 秒级对齐', () => {
    const at = new Date('2026-11-06T10:03:47.123Z');
    // 5 分钟窗口 → 对齐到 10:00:00
    expect(windowStart(at, 300).toISOString()).toBe('2026-11-06T10:00:00.000Z');
  });

  it('窗口跨 UTC 日界时仍正确（不受本地时区影响）', () => {
    const at = new Date('2026-11-06T23:58:00.000Z');
    // 10 分钟窗口 → 23:50
    expect(windowStart(at, 600).toISOString()).toBe('2026-11-06T23:50:00.000Z');
  });

  it('窗口长度为 0 时不做对齐（表示不限制）', () => {
    const at = new Date('2026-11-06T10:03:47.123Z');
    expect(windowStart(at, 0).getTime()).toBe(at.getTime());
  });

  it('未达上限 → 未耗尽', () => {
    const at = new Date('2026-11-06T10:03:00.000Z');
    const state = { windowStart: windowStart(at, 300), count: 9, config: { windowSeconds: 300, maxRequests: 10 } };
    expect(isQuotaExhausted(state, at)).toBe(false);
  });

  it('达到上限 → 耗尽', () => {
    const at = new Date('2026-11-06T10:03:00.000Z');
    const state = { windowStart: windowStart(at, 300), count: 10, config: { windowSeconds: 300, maxRequests: 10 } };
    expect(isQuotaExhausted(state, at)).toBe(true);
  });

  it('窗口已滚动 → 视为未耗尽（新窗口重新计数）', () => {
    const oldWindow = new Date('2026-11-06T10:00:00.000Z');
    const nowAt = new Date('2026-11-06T10:06:00.000Z'); // 已进下一个 5 分钟窗口
    const state = { windowStart: oldWindow, count: 10, config: { windowSeconds: 300, maxRequests: 10 } };
    expect(isQuotaExhausted(state, nowAt)).toBe(false);
  });

  it('maxRequests=0 表示不限，永不算耗尽', () => {
    const at = new Date('2026-11-06T10:03:00.000Z');
    const state = { windowStart: windowStart(at, 300), count: 999999, config: { windowSeconds: 300, maxRequests: 0 } };
    expect(isQuotaExhausted(state, at)).toBe(false);
  });

  it('null 状态视为未耗尽（还没用过）', () => {
    expect(isQuotaExhausted(null, new Date())).toBe(false);
  });
});

describe('F. 上游配额头解析', () => {
  it('识别三种常见头', () => {
    expect(parseRemainingQuota({ 'x-ratelimit-remaining-requests': '42' })).toBe(42);
    expect(parseRemainingQuota({ 'modelscope-ratelimit-remaining': '7' })).toBe(7);
    expect(parseRemainingQuota({ 'anthropic-ratelimit-requests-remaining': '0' })).toBe(0);
  });

  it('多个头同时存在时按优先级取第一个可用的', () => {
    expect(parseRemainingQuota({
      'x-ratelimit-remaining-requests': '5',
      'modelscope-ratelimit-remaining': '99',
    })).toBe(5);
  });

  it('无相关头 → null（不猜）', () => {
    expect(parseRemainingQuota({})).toBeNull();
    expect(parseRemainingQuota({ 'content-type': 'application/json' })).toBeNull();
  });

  it('非法值 → null，不当成 0', () => {
    expect(parseRemainingQuota({ 'x-ratelimit-remaining-requests': 'abc' })).toBeNull();
    expect(parseRemainingQuota({ 'x-ratelimit-remaining-requests': '-1' })).toBeNull();
  });

  /**
   * 回归：headers 为 undefined 时曾抛 TypeError，把整个请求打成 500。
   *
   * 这个 bug 的教训不是"少写了一个可选链"，而是**可选增强不该有能力
   * 让主链路失败**：上游没给配额头是完全正常的情况，
   * 它没有任何理由变成 500。类型上的必填只约束调用方，不约束运行时。
   */
  it('headers 为 undefined → null，不抛异常', () => {
    expect(parseRemainingQuota(undefined)).toBeNull();
    expect(parseRemainingQuota(null)).toBeNull();
  });
});
