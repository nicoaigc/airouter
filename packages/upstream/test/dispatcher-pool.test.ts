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
