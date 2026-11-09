/**
 * 在途计数与 least_conn 选路（FR-10）。
 *
 * ── 这一组为什么必须存在 ──
 * `least_conn` 在这个项目里长期是「枚举里有、行为退回原序」的死代码。
 * 原因不是排序难写，而是**没有度量**：没人维护"这个 Key 现在压着几条请求"。
 * 于是它和 round_robin 没接 rrCursor 时一样 —— 配置项存在、日志显示
 * "策略=least_conn"、行为却是"总打第一个"，只能靠观察请求分布才发现。
 *
 * 这里守两层：
 *  A. 计数器本身不会泄漏 / 不会变负（幂等释放）
 *  B. 排序真的按在途数走，且相等时稳定（可复现、可解释）
 */
import { describe, it, expect } from 'vitest';
import { arrangeCandidates, createInflightTracker } from '@airouter/core';

const c = (keyPk: string, priority = 10) => ({ keyPk, priority });

describe('A. InflightTracker 的计数语义', () => {
  it('begin 递增、release 递减', () => {
    const t = createInflightTracker();
    expect(t.get('k1')).toBe(0);
    const r1 = t.begin('k1');
    expect(t.get('k1')).toBe(1);
    t.begin('k1');
    expect(t.get('k1')).toBe(2);
    r1();
    expect(t.get('k1')).toBe(1);
  });

  it('release 幂等：重复调用只减一次（防止失败分支 + finally 各减一次）', () => {
    const t = createInflightTracker();
    const r = t.begin('k1');
    r();
    r();
    r();
    // 不是 -2：幂等闸门挡住了重复释放
    expect(t.get('k1')).toBe(0);
  });

  it('永不返回负数（变负会让该 Key 被永久置顶，比泄漏更糟）', () => {
    const t = createInflightTracker();
    const r = t.begin('k1');
    r();
    expect(t.get('k1')).toBeGreaterThanOrEqual(0);
    t.reset();
    expect(t.get('k1')).toBe(0);
  });

  it('多个 key 互不干扰', () => {
    const t = createInflightTracker();
    const a = t.begin('a');
    t.begin('b');
    t.begin('b');
    expect(t.get('a')).toBe(1);
    expect(t.get('b')).toBe(2);
    expect(t.total()).toBe(3);
    a();
    expect(t.total()).toBe(2);
  });

  it('归零后从 snapshot 消失（否则运维看不出谁在忙）', () => {
    const t = createInflightTracker();
    const r = t.begin('a');
    expect(t.snapshot()).toEqual([{ keyPk: 'a', inflight: 1 }]);
    r();
    expect(t.snapshot()).toEqual([]);
  });

  it('snapshot 按在途数降序（最忙的排最前）', () => {
    const t = createInflightTracker();
    t.begin('low');
    t.begin('high');
    t.begin('high');
    t.begin('high');
    t.begin('mid');
    t.begin('mid');
    expect(t.snapshot().map((e) => e.keyPk)).toEqual(['high', 'mid', 'low']);
  });

  it('Resource 竞争模拟：并发 10 条各自释放后必须归零', () => {
    const t = createInflightTracker();
    const releases = Array.from({ length: 10 }, () => t.begin('k'));
    expect(t.get('k')).toBe(10);
    for (const r of releases.reverse()) r();
    expect(t.get('k')).toBe(0);
    expect(t.total()).toBe(0);
  });
});

describe('B. least_conn 排序', () => {
  it('按在途数升序：最闲的排第一（这就是策略的意义）', () => {
    const t = createInflightTracker();
    t.begin('busy');
    t.begin('busy');
    t.begin('busy');
    t.begin('mid');

    const out = arrangeCandidates(
      [c('busy'), c('idle'), c('mid')],
      'least_conn',
      { inflight: (x) => t.get(x.keyPk) },
    );
    expect(out.map((x) => x.keyPk)).toEqual(['idle', 'mid', 'busy']);
  });

  it('在途数相等时按 keyPk 稳定（可复现，不依赖入参顺序）', () => {
    const t = createInflightTracker();
    const a = arrangeCandidates([c('c'), c('a'), c('b')], 'least_conn', {
      inflight: (x) => t.get(x.keyPk),
    });
    const b = arrangeCandidates([c('b'), c('c'), c('a')], 'least_conn', {
      inflight: (x) => t.get(x.keyPk),
    });
    expect(a.map((x) => x.keyPk)).toEqual(['a', 'b', 'c']);
    // 入参顺序不同，结果必须一致 —— 否则同一场景两次请求选不同 Key，无法解释
    expect(b.map((x) => x.keyPk)).toEqual(['a', 'b', 'c']);
  });

  it('长流场景：一个 Key 被占用后，下一条请求改选其它 Key', () => {
    const t = createInflightTracker();
    const keys = [c('k1'), c('k2')];

    // 第 1 条：都在空闲，按 keyPk 稳定 → 选 k1
    const first = arrangeCandidates(keys, 'least_conn', { inflight: (x) => t.get(x.keyPk) });
    expect(first[0]?.keyPk).toBe('k1');

    // 第 1 条还没结束（长流），k1 的在途数 = 1
    const release = t.begin(first[0]!.keyPk);

    // 第 2 条：必须避开仍被占用的 k1
    const second = arrangeCandidates(keys, 'least_conn', { inflight: (x) => t.get(x.keyPk) });
    expect(second[0]?.keyPk).toBe('k2');

    // 对照：同样场景下 round_robin 不会避开 —— 这就是要 least_conn 的理由
    release();
  });

  it('未传 inflight 时退化为稳定序，而不是假装均衡', () => {
    /**
     * 这条断言守的是"不许静默假装"：
     * 没有度量数据时必须可复现地退化，而不是用随机数冒充负载均衡 ——
     * 后者会让"策略=least_conn"变成一个无法验证的声明。
     */
    const out = arrangeCandidates([c('b'), c('a')], 'least_conn');
    expect(out.map((x) => x.keyPk)).toEqual(['a', 'b']);
  });

  it('跨优先级仍严格按 priority：负载不能抹平主备语义', () => {
    const t = createInflightTracker();
    // primary 忙、backup 空 → 但 priority 决定 backup 只能在 primary 之后
    t.begin('primary');
    t.begin('primary');

    const out = arrangeCandidates(
      [c('backup', 20), c('primary', 10)],
      'least_conn',
      { inflight: (x) => t.get(x.keyPk) },
    );
    expect(out.map((x) => x.keyPk)).toEqual(['primary', 'backup']);
  });

  it('不修改入参数组', () => {
    const t = createInflightTracker();
    const input = [c('b'), c('a')];
    arrangeCandidates(input, 'least_conn', { inflight: (x) => t.get(x.keyPk) });
    expect(input.map((x) => x.keyPk)).toEqual(['b', 'a']);
  });
});
