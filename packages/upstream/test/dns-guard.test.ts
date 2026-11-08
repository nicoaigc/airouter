/**
 * NFR-13 第二重：DNS 解析后逐 IP 校验（dns-guard）。
 *
 * 这组测试的价值在于**列出攻击面**，而不是"覆盖率好看"。每条用例
 * 都对应一种真实的绕过手法；写的时候顺序按攻击者的思路排。
 *
 * 注入 `lookupImpl` 而不是真查 DNS：真解析会让测试依赖网络，
 * 而且无法构造"TTL=0 先给公网再给内网"这种 rebinding 场景。
 */
import { describe, it, expect } from 'vitest';
import { isForbiddenIp, resolveAndCheck } from '@airouter/upstream';

/** 构造一个返回固定记录的 lookup 桩 */
function fakeLookup(records: Array<{ address: string; family: number }>) {
  return (async () => records) as never;
}

describe('isForbiddenIp：地址段判定', () => {
  it('回环段被识别为 loopback（与 private 区分开）', () => {
    expect(isForbiddenIp('127.0.0.1')).toEqual({ forbidden: true, loopback: true });
    expect(isForbiddenIp('127.255.255.254')).toEqual({ forbidden: true, loopback: true });
    expect(isForbiddenIp('::1')).toEqual({ forbidden: true, loopback: true });
  });

  it('私有段被识别为 forbidden 但非 loopback', () => {
    for (const ip of ['10.0.0.1', '192.168.1.1', '172.16.0.1', '172.31.255.255']) {
      expect(isForbiddenIp(ip)).toEqual({ forbidden: true, loopback: false });
    }
  });

  it('172.15 与 172.32 是公网，不在私有段内（边界不能多拦）', () => {
    expect(isForbiddenIp('172.15.0.1').forbidden).toBe(false);
    expect(isForbiddenIp('172.32.0.1').forbidden).toBe(false);
  });

  it('云元数据地址被拦（169.254.169.254）', () => {
    expect(isForbiddenIp('169.254.169.254').forbidden).toBe(true);
  });

  it('CGNAT 100.64/10 被拦，但 100.63 与 100.128 是公网', () => {
    expect(isForbiddenIp('100.64.0.1').forbidden).toBe(true);
    expect(isForbiddenIp('100.127.255.255').forbidden).toBe(true);
    expect(isForbiddenIp('100.63.0.1').forbidden).toBe(false);
    expect(isForbiddenIp('100.128.0.1').forbidden).toBe(false);
  });

  it('0.0.0.0/8 被拦（部分系统等价 localhost）', () => {
    expect(isForbiddenIp('0.0.0.0').forbidden).toBe(true);
    expect(isForbiddenIp('0.1.2.3').forbidden).toBe(true);
  });

  it('组播与保留段被拦', () => {
    expect(isForbiddenIp('224.0.0.1').forbidden).toBe(true);
    expect(isForbiddenIp('255.255.255.255').forbidden).toBe(true);
  });

  it('IPv4 映射的 IPv6 被解开后按 IPv4 判定', () => {
    // 这是最容易漏的一类：字符串看着像 IPv6，实际指向 127.0.0.1
    expect(isForbiddenIp('::ffff:127.0.0.1')).toEqual({ forbidden: true, loopback: true });
    expect(isForbiddenIp('::ffff:10.0.0.1')).toEqual({ forbidden: true, loopback: false });
    expect(isForbiddenIp('::ffff:8.8.8.8').forbidden).toBe(false);
  });

  it('IPv6 链路本地、唯一本地、组播被拦', () => {
    expect(isForbiddenIp('fe80::1').forbidden).toBe(true);
    expect(isForbiddenIp('fc00::1').forbidden).toBe(true);
    expect(isForbiddenIp('fd12:3456::1').forbidden).toBe(true);
    expect(isForbiddenIp('ff02::1').forbidden).toBe(true);
  });

  it('正常公网 IP 放行', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '104.18.0.1', '2606:4700::1111']) {
      expect(isForbiddenIp(ip).forbidden).toBe(false);
    }
  });

  it('非 IP 字符串保守拒绝（不该走到这里，但不能放行）', () => {
    expect(isForbiddenIp('not-an-ip').forbidden).toBe(true);
    expect(isForbiddenIp('').forbidden).toBe(true);
  });
});

describe('resolveAndCheck：字面量地址', () => {
  it('公网 IP 字面量直接放行，不做 DNS', async () => {
    const r = await resolveAndCheck('8.8.8.8');
    expect(r.ok).toBe(true);
    expect(r.address).toBe('8.8.8.8');
    expect(r.family).toBe(4);
  });

  it('私有 IP 字面量被拒', async () => {
    const r = await resolveAndCheck('10.1.2.3');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_private');
  });

  it('环回字面量默认拒绝', async () => {
    const r = await resolveAndCheck('127.0.0.1', { allowLiteralLoopback: false });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_loopback');
  });

  it('显式允许时环回字面量放行（本机 mock 上游场景）', async () => {
    const r = await resolveAndCheck('127.0.0.1', { allowLiteralLoopback: true });
    expect(r.ok).toBe(true);
    expect(r.address).toBe('127.0.0.1');
  });
});

describe('resolveAndCheck：域名解析（核心防线）', () => {
  it('解析到公网 → 放行并返回地址', async () => {
    const r = await resolveAndCheck('api.example.com', {
      lookupImpl: fakeLookup([{ address: '104.18.0.1', family: 4 }]),
    });
    expect(r.ok).toBe(true);
    expect(r.address).toBe('104.18.0.1');
    expect(r.all).toEqual(['104.18.0.1']);
  });

  it('域名解析到环回 → 拒绝（DNS rebinding 的主场景）', async () => {
    const r = await resolveAndCheck('evil.example.com', {
      lookupImpl: fakeLookup([{ address: '127.0.0.1', family: 4 }]),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_loopback');
    expect(r.detail).toContain('rebinding');
  });

  it('域名解析到私网 → 拒绝', async () => {
    const r = await resolveAndCheck('internal.example.com', {
      lookupImpl: fakeLookup([{ address: '10.0.0.5', family: 4 }]),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_private');
  });

  /**
   * 这条最关键：**只校验第一条记录是典型漏洞**。
   * 攻击者把公网 IP 放第一条、内网放第二条，就能绕过"只看第一个"的实现。
   */
  it('多条记录里有一条是内网 → 整体拒绝（不能只校验第一条）', async () => {
    const r = await resolveAndCheck('mixed.example.com', {
      lookupImpl: fakeLookup([
        { address: '104.18.0.1', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_loopback');
    // 全量记录都要暴露，便于排查
    expect(r.all).toEqual(['104.18.0.1', '127.0.0.1']);
  });

  it('内网在第一位的多记录同样被拒', async () => {
    const r = await resolveAndCheck('mixed2.example.com', {
      lookupImpl: fakeLookup([
        { address: '192.168.1.1', family: 4 },
        { address: '8.8.8.8', family: 4 },
      ]),
    });
    expect(r.ok).toBe(false);
  });

  it('DNS 解析失败 → dns_failed（不静默放行）', async () => {
    const r = await resolveAndCheck('nxdomain.example.com', {
      lookupImpl: (async () => {
        throw new Error('ENOTFOUND');
      }) as never,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('dns_failed');
  });

  it('解析成功但零记录 → no_address', async () => {
    const r = await resolveAndCheck('empty.example.com', {
      lookupImpl: fakeLookup([]),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('no_address');
  });

  it('解析到 IPv6 公网地址 → 放行并带 family=6', async () => {
    const r = await resolveAndCheck('v6.example.com', {
      lookupImpl: fakeLookup([{ address: '2606:4700::1111', family: 6 }]),
    });
    expect(r.ok).toBe(true);
    expect(r.family).toBe(6);
  });

  it('解析到 IPv6 环回 → 拒绝', async () => {
    const r = await resolveAndCheck('v6loop.example.com', {
      lookupImpl: fakeLookup([{ address: '::1', family: 6 }]),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_loopback');
  });

  /**
   * 这条是设计边界的显式声明：**"允许本机地址"不等于
   * "允许任何域名变成本机地址"**。
   *
   * 即使 AIROUTER_ALLOW_LOOPBACK_UPSTREAM=1，域名解析到环回也必须拒绝。
   * 否则一个指向 localhost 的公网域名就能绕过整道防线。
   */
  it('即使允许环回字面量，域名解析到环回仍被拒', async () => {
    const r = await resolveAndCheck('evil.example.com', {
      allowLiteralLoopback: true,
      lookupImpl: fakeLookup([{ address: '127.0.0.1', family: 4 }]),
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('resolves_to_loopback');
  });
});
