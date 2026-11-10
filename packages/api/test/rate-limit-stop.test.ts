/**
 * 429 限流的正确处置（FR-10 / D-29 修订）。
 *
 * ── 这一组守的是一次"改错了再改回来"的完整认识过程 ──
 *
 * 现场：一条 2 MiB 请求跑了 **424.6 秒**才 503。日志推算：
 * `424.6 ÷ 7 = 60.7s/候选`，而单候选最坏 = `30s + 0.5s + 30s = 60.5s`。
 * 也就是说耗时 = 「7 个候选 × 每个 2 次 30s 超时」。
 *
 * 第一版修错了：把 429 判成 `accountWide`（"同账号 Key 共享配额，
 * 换 Key 必然撞同一堵墙，所以跳过同账号所有兄弟"）。
 * **这个假设是错的**，靠逐 Key 直测推翻 —— 同账号 7 个 Key 在同一时刻：
 *
 *     aeb6415b -> 429 rps exhausted
 *     886f2eb9 -> OK
 *     d34a6af4 -> OK
 *     7eef3665 -> 429 tpm exhausted
 *     c6a7269c -> 429 tpm exhausted
 *     b242770b -> 429 tpm exhausted
 *     6ad8db81 -> 429 inference exceeds tpm/rpm limit
 *
 * **2 个正常、5 个被限流** → 限流是 **Key 级独立配额**。
 * 第一版的行为是"把一个 Key 的 429 当成整账号失效"，把 2 个健康 Key
 * 一起枪毙，用户看到连续 503 —— 比原来更糟。
 *
 * 真正的病根是**同一个 Key 重试 3 次**：429 是分钟级窗口，
 * 500ms/1s 的指数退避完全落在同一窗口内，后两次必然继续 429。
 *
 * 所以本文件锁两件事：
 *  A. `tryCandidates` 层面：429 **不**终止、**不**跳过任何候选
 *  B. `fetch.ts` 层面：429 **不在同一个 Key 上重试**（除非有 Retry-After）
 */
import { describe, it, expect } from 'vitest';
import { classifyStopSignal, tryCandidates, type ExpandedCandidate } from '@airouter/core';
import { isTerminalFailure } from '../src/stop-signal';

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

/** 复刻现场：同一账号 7 个 Key，其中只有 2 个健康 */
const sameAccountKeys = Array.from({ length: 7 }, (_, i) => c(`k${i}`, 'sensenova'));
const HEALTHY = new Set(['k1', 'k2']);

describe('A. classifyStopSignal：只有请求级错误才终止', () => {
  it('400 / 413 / 422 → terminal', () => {
    for (const s of [400, 413, 422]) {
      expect(classifyStopSignal('http_4xx', s)).toEqual({ terminal: true });
    }
  });

  it('429 绝不终止（限流是 Key 级独立配额，换 Key 可能就好）', () => {
    /**
     * 这条是**推翻第一版的关键断言**。
     * 第一版返回 `{ accountWide: true }` 导致同账号健康 Key 被跳过。
     */
    expect(classifyStopSignal('rate_limited', 429)).toEqual({});
    expect(classifyStopSignal('http_4xx', 429)).toEqual({});
  });

  it('401/403 不终止（凭据问题换 Key 有效）', () => {
    expect(classifyStopSignal('http_4xx', 401)).toEqual({});
    expect(classifyStopSignal('http_4xx', 403)).toEqual({});
  });

  it('5xx / timeout / network 不终止（正常 fallback）', () => {
    expect(classifyStopSignal('http_5xx', 500)).toEqual({});
    expect(classifyStopSignal('timeout')).toEqual({});
    expect(classifyStopSignal('network')).toEqual({});
  });

  it('api 层布尔与 core 判定一致（防两处漂移）', () => {
    expect(isTerminalFailure('http_4xx', 400)).toBe(true);
    expect(isTerminalFailure('http_4xx', 429)).toBe(false);
  });
});

describe('B. tryCandidates 遇到 429：继续换 Key，直到找到健康的那个', () => {
  it('7 个 Key 里 2 个健康 → 最终成功，且试过的 Key 里包含健康的那个', async () => {
    const calls: string[] = [];
    const r = await tryCandidates({
      candidates: sameAccountKeys,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        if (HEALTHY.has(cand.keyPk)) return { ok: true as const, response: { hit: cand.keyPk } };
        /**
         * 复刻上游真实响应：429 + 不加 accountWide/terminal 标记
         * （因为限流是 Key 级的，换 Key 有效）。
         */
        return {
          ok: false as const,
          kind: 'rate_limited',
          statusCode: 429,
          reason: 'upstream 429: tpm exhausted',
          ...classifyStopSignal('rate_limited', 429),
        };
      },
    });

    expect(r.ok).toBe(true);
    if (r.ok) expect(HEALTHY.has(r.candidate.keyPk)).toBe(true);
    /**
     * 关键：必须一路试到健康的那一个，不能因为前面 429 就停。
     * 第一版会在这里只调 1 次就返回失败。
     */
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.some((k) => HEALTHY.has(k))).toBe(true);
  });

  it('全部 Key 都 429 → 失败，但每个 Key 只被调一次（不重试）', async () => {
    /**
     * 这条守的是"重试次数不放大等待"。真实重试发生在 fetch.ts 内部，
     * 这里只能断言数据面没对同一 Key 重复投递。
     * fetch.ts 侧的"429 不重试"由 upstream 包的测试覆盖（见
     * `fetch-retry.test.ts` 的 shouldRetrySameKey 用例）。
     */
    const calls: string[] = [];
    const r = await tryCandidates({
      candidates: sameAccountKeys,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        return {
          ok: false as const,
          kind: 'rate_limited',
          statusCode: 429,
          reason: 'tpm',
          ...classifyStopSignal('rate_limited', 429),
        };
      },
    });

    expect(r.ok).toBe(false);
    // 每个候选只投递一次（去重后长度等于候选数）
    expect(new Set(calls).size).toBe(calls.length);
    expect(calls.length).toBe(7);
  });

  it('400 立刻停止：只调 1 次，且 stoppedBy=terminal', async () => {
    const calls: string[] = [];
    const r = await tryCandidates({
      candidates: sameAccountKeys,
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        return {
          ok: false as const,
          kind: 'http_4xx',
          statusCode: 400,
          reason: 'invalid parameter',
          ...classifyStopSignal('http_4xx', 400),
        };
      },
    });

    expect(calls).toEqual(['k0']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.stoppedBy).toBe('terminal');
  });

  it('5xx 仍逐个 fallback（瞬时故障换 Key 有意义）', async () => {
    const calls: string[] = [];
    const r = await tryCandidates({
      candidates: [c('a1', 'A'), c('b1', 'B')],
      deliver: async (cand) => {
        calls.push(cand.keyPk);
        if (cand.keyPk === 'a1') {
          return { ok: false as const, kind: 'http_5xx', statusCode: 500, reason: 'boom', ...classifyStopSignal('http_5xx', 500) };
        }
        return { ok: true as const, response: {} };
      },
    });

    expect(calls).toEqual(['a1', 'b1']);
    expect(r.ok).toBe(true);
  });
});
