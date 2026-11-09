/**
 * NFR-04：pinned Agent 不泄漏（30 min 长稳压测抓到的真实缺陷回归）。
 *
 * 背景：原先 `prepareSecureDispatcher` 每次请求都 `new Agent()` 且从不关闭。
 * 20 并发跑 85 秒后句柄耗尽，之后所有请求变成 `network` 失败，
 * rss 从 639 MB 涨到 1064 MB。短时压测（20~30 s）完全看不出来。
 *
 * 这组测试盯的是「重复调用不会让池无限增长」，而不是 SQL 或协议逻辑：
 * 只要有人把池化改回每请求 new，下面的第 3 条会立刻变红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getPinnedAgent,
  pinnedAgentPoolSize,
  closePinnedAgents,
  prepareSecureDispatcher,
  pinnedLookupResult,
} from '@airouter/upstream';

/** 与 dns-guard.test.ts 相同的注入写法：不真查 DNS */
function fakeLookup(records: Array<{ address: string; family: number }>) {
  return (async () => records) as never;
}

const PUBLIC = fakeLookup([{ address: '93.184.216.34', family: 4 }]);

beforeEach(async () => {
  await closePinnedAgents();
});

afterEach(async () => {
  await closePinnedAgents();
});

describe('pinned Agent 共享池', () => {
  it('同一已校验 IP 复用同一个 dispatcher', () => {
    const a = getPinnedAgent({ address: '93.184.216.34', family: 4 });
    const b = getPinnedAgent({ address: '93.184.216.34', family: 4 });
    expect(a).toBe(b);
    expect(pinnedAgentPoolSize()).toBe(1);
  });

  it('不同 IP / 不同超时预算绝不共用（否则会连错地址）', () => {
    const a = getPinnedAgent({ address: '93.184.216.34', family: 4 });
    const b = getPinnedAgent({ address: '93.184.216.35', family: 4 });
    const c = getPinnedAgent({ address: '93.184.216.34', family: 4, timeoutMs: 9000 });
    expect(b).not.toBe(a);
    expect(c).not.toBe(a);
    expect(pinnedAgentPoolSize()).toBe(3);
  });

  it('prepareSecureDispatcher 连续 500 次调用，池大小仍为 1（长稳泄漏回归）', async () => {
    for (let i = 0; i < 500; i += 1) {
      const r = await prepareSecureDispatcher('https://api.example.com/v1', { lookupImpl: PUBLIC });
      expect(r.ok).toBe(true);
    }
    expect(pinnedAgentPoolSize()).toBe(1);
  });

  it('多次出站仍逐 IP 复检：解析到环回时拒绝且不留下 dispatcher', async () => {
    // 先放行一次，制造"池里已有该域名旧 IP"的状态
    const first = await prepareSecureDispatcher('https://rebind.example.com/v1', { lookupImpl: PUBLIC });
    expect(first.ok).toBe(true);
    expect(pinnedAgentPoolSize()).toBe(1);

    const bad = await prepareSecureDispatcher('https://rebind.example.com/v1', {
      lookupImpl: fakeLookup([{ address: '127.0.0.1', family: 4 }]),
    });
    expect(bad.ok).toBe(false);
    expect(pinnedAgentPoolSize()).toBe(1); // 拒绝路径不能凭空造 Agent
  });

  it('LRU 上限：大量不同地址不会让池无限增长', () => {
    for (let i = 0; i < 80; i += 1) {
      getPinnedAgent({ address: `93.184.216.${(i % 250) + 1}`, family: 4 });
    }
    expect(pinnedAgentPoolSize()).toBeLessThanOrEqual(64);
  });

  it('closePinnedAgents 清空池，之后再取是新实例', async () => {
    const a = getPinnedAgent({ address: '93.184.216.34', family: 4 });
    await closePinnedAgents();
    expect(pinnedAgentPoolSize()).toBe(0);
    const b = getPinnedAgent({ address: '93.184.216.34', family: 4 });
    expect(b).not.toBe(a);
  });
});

/**
 * 真实事故回归：pinned lookup 必须遵守 undici 的 `options.all` 约定，
 * 否则真实域名一律连不上。
 *
 * 事故形态：undici 实际传 `{ hints: 0, all: true }`，要求回调
 * `(null, [{ address, family }])`；旧实现固定回调 `(null, ip, family)`，
 * undici 抛 `ERR_INVALID_IP_ADDRESS` → fetch TypeError → 被归类成 `network`
 * → 对外只剩一片 `all_failed` 503，真实原因被完全掩盖。
 *
 * 为什么之前 43 万请求压测没抓到：压测与单测的 mock 上游都是 `127.0.0.1`
 * 字面量 IP，undici 对字面量 IP **不走 lookup**，这段代码从未执行。
 * 所以这里直接测纯函数 `pinnedLookupResult`，既不需要真实网络，
 * 也不需要反射 undici 内部实现。
 */
describe('pinned lookup 契约（域名出站回归）', () => {
  it('all 为 true 时返回数组（这正是 ERR_INVALID_IP_ADDRESS 的成因）', () => {
    // 模拟 undici 实际传入的完整形态 { hints: 0, all: true }
    const r = pinnedLookupResult('93.184.216.34', 4, { hints: 0, all: true } as { all?: boolean });
    expect(Array.isArray(r)).toBe(true);
    expect(r).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('all 为假或缺失时返回单个地址字符串', () => {
    for (const opts of [{ all: false }, {}, undefined]) {
      expect(pinnedLookupResult('93.184.216.34', 4, opts)).toBe('93.184.216.34');
    }
  });

  it('IPv6 在数组模式下 family 仍为 6（不能被写成 4）', () => {
    const r = pinnedLookupResult('2606:2800:220:1:248:1893:25c8:1946', 6, { all: true });
    expect(r).toEqual([{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]);
  });

  it('钉死的是已校验地址，不会回退成主机名（防 rebinding 的意义所在）', () => {
    const r = pinnedLookupResult('93.184.216.34', 4, { all: true });
    expect(JSON.stringify(r)).not.toContain('example.com');
    expect(JSON.stringify(r)).toContain('93.184.216.34');
  });
});
