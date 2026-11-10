/**
 * 429 账号级限流的提前终止（FR-10 等待时间优化 / D-29）。
 *
 * ── 这一组守的是一次**实测到的 7 分钟等待** ──
 * 现场：一个 2 MiB 的请求撞上上游 `429 inference exceeds tpm/rpm limit`。
 * 商汤那个账号下有 **7 个 Key**，共享同一份 TPM/RPM 配额。
 * 网关把它当"瞬时错误"处理，于是 7 个 Key 逐个重试（每个 3 次尝试 ×
 * 30s 超时），日志显示 **363.9 秒 / 424.6 秒**后才返回 503 ——
 * 而结论与第一次就返回完全一样。
 *
 * 推算吻合：424.6 ÷ 7 = 60.7s/候选，而单候选最坏 = 30s + 0.5s + 30s = 60.5s。
 *
 * 所以这里锁的不是"错误码对不对"，而是**到底调了几次上游**。
 */
import { describe, it, expect } from 'vitest';
import { classifyStopSignal, tryCandidates, type ExpandedCandidate } from '@airouter/core';
import { isAccountWideFailure, isTerminalFailure } from '../src/stop-signal';
import { skipIfAccountBlocked } from '../src/account-skip';

const c = (keyPk: string, accountPk: string): ExpandedCandidate => ({
  keyPk,
  accountPk,
  accountName: `acct-${accountPk}`,
  realModel: 'm',
  baseUrl: 'https://x.example.com/v1',
  authStyle: 'bearer',
  status: 'active',
  priority: 10,
});

/** 同一账号下的 7 个 Key —— 复刻现场配置 */
const sameAccountKeys = Array.from({ length: 7 }, (_, i) => c(`k${i}`, 'sensenova'));

describe('A. classifyStopSignal：三类失败的处置不同', () => {
  it('429 → accountWide（跳过同账号，但保留其它账号）', () => {
    expect(classifyStopSignal('rate_limited', 429)).toEqual({ accountWide: true });
    // 只看状态码也要能命中（kind 有时是通用的 http_4xx）
    expect(classifyStopSignal('http_4xx', 429)).toEqual({ accountWide: true });
  });

  it('400 / 413 / 422 → terminal（请求本身有问题，换谁都一样）', () => {
    for (const s of [400, 413, 422]) {
      expect(classifyStopSignal('http_4xx', s)).toEqual({ terminal: true });
    }
  });

  it('401/403 不算 terminal：换账号通常有效，且熔断已按 auth 冻结', () => {
    /**
     * 这条防的是"过度终止"：把 401 当 terminal 会让多账号冗余形同虚设 ——
     * 一个 Key 凭据过期就整条请求失败，而另一个账号明明可用。
     */
    expect(classifyStopSignal('http_4xx', 401)).toEqual({});
    expect(classifyStopSignal('http_4xx', 403)).toEqual({});
  });

  it('5xx / timeout / network → 什么都不返回（该正常 fallback）', () => {
    expect(classifyStopSignal('http_5xx', 500)).toEqual({});
    expect(classifyStopSignal('timeout', undefined)).toEqual({});
    expect(classifyStopSignal('network', undefined)).toEqual({});
  });

  it('api 层的两个布尔与 core 判定一致（防止两处漂移）', () => {
    expect(isTerminalFailure('http_4xx', 400)).toBe(true);
    expect(isTerminalFailure('http_4xx', 429)).toBe(false);
    expect(isAccountWideFailure('rate_limited', 429)).toBe(true);
    expect(isAccountWideFailure('http_4xx', 400)).toBe(false);
  });
});

describe('B. tryCandidates：429 后不再逐个撞同账号的 Key', () => {
  it('7 个同账号 Key，429 后只调上游 1 次（旧行为是 7 次 × 3 尝试）', async () => {
    const calls: string[] = [];
    const r = await tryCandidates({
      candidates: sameAccountKeys,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        const stop = classifyStopSignal('rate_limited', 429);
        return { ok: false as const, kind: 'rate_limited', statusCode: 429, reason: 'tpm exceeded', ...stop };
      },
    });

    /**
     * 核心断言：只碰了 1 个 Key。
     *
     * 这不是"少试几次"的优化，而是 6 秒 vs 424 秒的差别 ——
     * 因为每个候选在 upstream 层还会重试 3 次、每次最多 30s 超时。
     */
    expect(calls).toEqual(['k0']);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // 其余 6 个记为 skipped，不是 failed —— 它们没被真的试过
      const skipped = r.failures.filter((f) => f.kind === 'skipped');
      expect(skipped).toHaveLength(6);
      expect(skipped[0]?.reason).toContain('rate-limited');
      expect(skipped[0]?.reason).toContain('without calling upstream');
    }
  });

  it('多账号时：限流账号被跳过，但另一个账号仍会被尝试（不能一刀切终止）', async () => {
    /**
     * 这条是上一层的**反向约束**，同样是真实风险：
     * 如果为了省时间把 429 当 terminal 直接终止，多账号冗余就废了。
     * 正确行为是「只跳过同账号的兄弟」。
     */
    const calls: string[] = [];
    const candidates = [
      c('a1', 'acct-A'),
      c('a2', 'acct-A'),
      c('b1', 'acct-B'),
    ];

    const r = await tryCandidates({
      candidates,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        if (cand.accountPk === 'acct-A') {
          const stop = classifyStopSignal('rate_limited', 429);
          return { ok: false as const, kind: 'rate_limited', statusCode: 429, reason: 'tpm', ...stop };
        }
        return { ok: true as const, response: { body: 'ok' } };
      },
    });

    // A 的第一个撞 429 → 跳过 A2 → 试 B1 成功
    expect(calls).toEqual(['a1', 'b1']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.candidate.keyPk).toBe('b1');
  });

  it('400 是请求级：立刻停止，一个 Key 都不多试', async () => {
    const calls: string[] = [];
    const candidates = [c('a1', 'acct-A'), c('b1', 'acct-B'), c('b2', 'acct-B')];

    const r = await tryCandidates({
      candidates,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        const stop = classifyStopSignal('http_4xx', 400);
        return { ok: false as const, kind: 'http_4xx', statusCode: 400, reason: 'invalid param', ...stop };
      },
    });

    /**
     * 400 与账号无关、与 Key 无关 —— 换谁都一样。
     * 继续试的坏处不只是慢：会给所有 Key 各记一次失败，
     * 把熔断状态批量误伤（本来完全健康的 Key 被冻 30 分钟）。
     */
    expect(calls).toEqual(['a1']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.stoppedBy).toBe('terminal');
  });

  it('5xx 仍逐个 fallback（瞬时故障换 Key 有意义）', async () => {
    const calls: string[] = [];
    const candidates = [c('a1', 'acct-A'), c('b1', 'acct-B')];

    const r = await tryCandidates({
      candidates,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        if (cand.keyPk === 'a1') {
          return { ok: false as const, kind: 'http_5xx', statusCode: 500, reason: 'boom', ...classifyStopSignal('http_5xx', 500) };
        }
        return { ok: true as const, response: {} };
      },
    });

    // 这条防"过度优化"：5xx 必须继续 fallback，否则容错能力退化
    expect(calls).toEqual(['a1', 'b1']);
    expect(r.ok).toBe(true);
  });
});

describe('C. skipIfAccountBlocked', () => {
  it('同账号返回 skipped 条目，且说明"没有真的调用上游"', () => {
    const e = skipIfAccountBlocked(c('k1', 'A'), 'A');
    expect(e).not.toBeNull();
    expect(e?.kind).toBe('skipped');
    expect(e?.reason).toContain('without calling upstream');
  });

  it('不同账号返回 null（不拦）', () => {
    expect(skipIfAccountBlocked(c('k1', 'B'), 'A')).toBeNull();
  });

  it('未限流时一律 null', () => {
    expect(skipIfAccountBlocked(c('k1', 'A'), null)).toBeNull();
  });
});
