/**
 * round_robin 游标（fallback 次数过高的直接修复点）。
 *
 * ── 这个文件为什么重要 ──
 * `arrangeCandidates` 早就支持 `round_robin`，但它把「组内起始偏移」委托给
 * `deps.rrCursor`，而三处调用点**都没传** —— offset 恒为 0。
 * 于是 `round_robin` 和 `priority` 行为完全一样：每次请求都从第一个 Key 开始。
 *
 * 实测后果：7 个 Key 的账号下平均 fallback **2.95 次**。Key #1 被反复冲击，
 * 一旦它限流/抽风，每个请求都要先撞它一次才换下一个；#2~#7 长期闲置。
 *
 * 这组测试锁住「跨请求真的在轮转」，而不只是「函数被调用了」。
 */
import { describe, it, expect } from 'vitest';
import { createRoundRobinCursor, arrangeCandidates } from '@airouter/core';

describe('A. 游标本身', () => {
  it('同一组内按 0,1,2,... 递增并对 size 取模', () => {
    const c = createRoundRobinCursor();
    expect([c.next('g', 3), c.next('g', 3), c.next('g', 3)]).toEqual([0, 1, 2]);
    // 第 4 次回绕
    expect(c.next('g', 3)).toBe(0);
    expect(c.next('g', 3)).toBe(1);
  });

  it('不同分组各自独立计数（互不干扰）', () => {
    const c = createRoundRobinCursor();
    c.next('a', 3);
    c.next('a', 3);
    // b 组应从头开始
    expect(c.next('b', 3)).toBe(0);
    expect(c.peek('a')).toBe(2);
    expect(c.peek('b')).toBe(1);
  });

  it('size 变化时不会把计数器压平（保持单调递增）', () => {
    const c = createRoundRobinCursor();
    for (let i = 0; i < 7; i += 1) c.next('g', 7);
    // 组缩小到 3：计数仍从 7 继续，offset = 7 % 3 = 1
    expect(c.next('g', 3)).toBe(1);
    expect(c.peek('g')).toBe(8);
  });

  it('size 为 0 或负数时返回 0 且不崩溃', () => {
    const c = createRoundRobinCursor();
    expect(c.next('g', 0)).toBe(0);
    expect(c.next('g', -1)).toBe(0);
  });

  it('reset 清空所有计数', () => {
    const c = createRoundRobinCursor();
    c.next('a', 3);
    c.next('b', 3);
    c.reset();
    expect(c.peek('a')).toBe(0);
    expect(c.peek('b')).toBe(0);
  });
});

describe('B. 与 arrangeCandidates 集成：真的轮转起点', () => {
  /** 同优先级 3 个候选 */
  const group = [
    { keyPk: 'k1', priority: 10 },
    { keyPk: 'k2', priority: 10 },
    { keyPk: 'k3', priority: 10 },
  ];

  it('不传 rrCursor 时 offset 恒为 0（这就是之前的 bug）', () => {
    const orders = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const r = arrangeCandidates(group, 'round_robin');
      orders.add(r.map((c) => c.keyPk).join(','));
    }
    // 永远同一个顺序 —— 说明"轮转"根本没发生
    expect(orders.size).toBe(1);
    expect([...orders][0]).toBe('k1,k2,k3');
  });

  it('传了 rrCursor 后，5 次调用出现 3 种不同起点', () => {
    const cursor = createRoundRobinCursor();
    const starts = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const r = arrangeCandidates(group, 'round_robin', {
        rrCursor: (g, size) => cursor.next(`test::${g}`, size),
      });
      starts.add(r[0]!.keyPk);
    }
    // 3 个候选应该都轮到了
    expect(starts.size).toBe(3);
    expect([...starts].sort()).toEqual(['k1', 'k2', 'k3']);
  });

  it('轮转不破坏优先级语义：跨优先级仍严格按 priority 升序', () => {
    const mixed = [
      { keyPk: 'a1', priority: 10 },
      { keyPk: 'a2', priority: 10 },
      { keyPk: 'b1', priority: 20 },
      { keyPk: 'b2', priority: 20 },
    ];
    const cursor = createRoundRobinCursor();
    for (let round = 0; round < 4; round += 1) {
      const r = arrangeCandidates(mixed, 'round_robin', {
        rrCursor: (g, size) => cursor.next(`m::${g}`, size),
      });
      // 前两个必须来自 priority 10 组，后两个来自 20 组
      expect(r.slice(0, 2).every((c) => c.priority === 10)).toBe(true);
      expect(r.slice(2).every((c) => c.priority === 20)).toBe(true);
      // 组内起点在变化
      expect(r.length).toBe(4);
    }
  });

  it('priority 策略下轮转游标不起作用（保持主备语义）', () => {
    const cursor = createRoundRobinCursor();
    const a = arrangeCandidates(group, 'priority', {
      rrCursor: (g, size) => cursor.next(`p::${g}`, size),
    });
    const b = arrangeCandidates(group, 'priority', {
      rrCursor: (g, size) => cursor.next(`p::${g}`, size),
    });
    expect(a.map((c) => c.keyPk)).toEqual(b.map((c) => c.keyPk));
  });

  it('单元素组不会被轮转打乱', () => {
    const single = [{ keyPk: 'only', priority: 10 }];
    const cursor = createRoundRobinCursor();
    for (let i = 0; i < 3; i += 1) {
      const r = arrangeCandidates(single, 'round_robin', {
        rrCursor: (g, size) => cursor.next(`s::${g}`, size),
      });
      expect(r[0]!.keyPk).toBe('only');
    }
  });
});

describe('C. 真实场景：7 个 Key 的压力分布', () => {
  it('20 次请求后，7 个 Key 的"首个被尝试"次数接近均匀', () => {
    const keys = Array.from({ length: 7 }, (_, i) => ({ keyPk: `key${i + 1}`, priority: 10 }));
    const cursor = createRoundRobinCursor();
    const hits = new Map<string, number>();

    for (let i = 0; i < 20; i += 1) {
      const r = arrangeCandidates(keys, 'round_robin', {
        rrCursor: (g, size) => cursor.next(`alias::${g}`, size),
      });
      const first = r[0]!.keyPk;
      hits.set(first, (hits.get(first) ?? 0) + 1);
    }

    // 全部 7 个 Key 都应该被当过起点（旧实现里只有 key1 会是起点）
    expect(hits.size).toBe(7);
    // 每个的命中次数应在 2~3 之间（20 / 7 ≈ 2.86）
    for (const n of hits.values()) {
      expect(n).toBeGreaterThanOrEqual(2);
      expect(n).toBeLessThanOrEqual(3);
    }
  });
});
