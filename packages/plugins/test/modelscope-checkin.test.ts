/**
 * modelscope 签到的「确认层」回归（2026-11-28）。
 *
 * 真实事故：账号当天在网页手动签过到，账单因为异步落库还没出现
 * daily_active，插件读到第一页 50 条就判定「不完整」，保守报 failed。
 * 面板因此显示「待签到」，而额度其实已经到账。
 *
 * 这组用例钉住三件事：
 *   ① earn/rules.today_used 是第二个确认源，确认后不再触碰 login/info
 *   ② 账单最多读两页，扫到早于今天的记录就停
 *   ③ 「请求失败」「两页都满」「24h 冷却」是三种不同的结论
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MOD_URL = new URL('../../../plugins/runtime/modelscope/index.mjs', import.meta.url).href;
const mod: any = await import(/* @vite-ignore */ MOD_URL);
const I = mod._internal;

const profile = I.CN;
const realFetch = globalThis.fetch;

function resp(body: unknown, status = 200): Response {
  return {
    status,
    headers: { get: () => null },
    body: null,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function earn(rule: string, day: string, amount = 200) {
  return {
    rule_key: rule,
    total_amount: amount,
    gmt_created: `${day} 10:00:00`,
    type: 'EARN',
    title: '注册并登录',
  };
}

/** 北京时间墙钟字符串（上游 gmt_created 的形状） */
function bjtStamp(ms: number): string {
  const iso = new Date(ms + 8 * 3600_000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

let token = '';
let pages: Record<number, any[]>;
let ruleRows: any[];
let failPage: number;
let failRules: boolean;
let touches: number;
let urls: string[];

beforeEach(() => {
  token = `ms-test-${Math.random().toString(36).slice(2)}`;
  pages = {};
  ruleRows = [{ rule_key: 'daily_active', today_used: 0, amount: 200 }];
  failPage = 0;
  failRules = false;
  touches = 0;
  urls = [];
  globalThis.fetch = vi.fn(async (input: any) => {
    const u = String(input);
    urls.push(u);
    if (u.includes('/api/v1/users/login/info')) {
      touches += 1;
      return resp({ success: true, data: { NickName: 'tester' } });
    }
    if (u.includes('/magicubes/transactions')) {
      const p = Number(new URL(u).searchParams.get('page') ?? '1');
      if (p === failPage) throw new Error('network down');
      return resp({ success: true, data: { records: pages[p] ?? [] } });
    }
    if (u.includes('/magicubes/earn/rules')) {
      if (failRules) throw new Error('network down');
      return resp({ success: true, data: ruleRows });
    }
    throw new Error(`unexpected URL ${u}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

const deadline = () => Date.now() + 25_000;

describe('earn/rules 兜底：读到「今天已领」就不再触碰签到接口', () => {
  it('账单尚无 daily_active 但 today_used=1 → already，且不触碰 login/info', async () => {
    const today = I.todayCN();
    const yesterday = I.todayCN(Date.now() - 86_400_000);
    pages = { 1: [earn('interaction_like', today), earn('interaction_like', yesterday)] };
    ruleRows = [{ rule_key: 'daily_active', today_used: 1, amount: 200 }];

    const out = await I.claim(profile, token, deadline());

    expect(out.outcome).toBe('already');
    expect(touches).toBe(0);
    expect(urls.some((u) => u.includes('earn/rules'))).toBe(true);
  });

  it('earn/rules 读失败不算证据，不把「没证据」说成「今天没领」', async () => {
    failRules = true;
    const out = await I.claim(profile, token, deadline());
    // 空账单是完整的（0 行 < 50），于是走触碰路径；rules 失败没有改变结论。
    expect(out.outcome).not.toBe('failed');
    expect(touches).toBe(1);
  });
});

describe('账单分页：两页为上限，越过今天即停', () => {
  it('第一页就有昨天的记录 → 只读一页，complete=true', async () => {
    const today = I.todayCN();
    const yesterday = I.todayCN(Date.now() - 86_400_000);
    pages = { 1: [earn('daily_active', today), earn('interaction_like', yesterday)] };

    const led = await I.ledger(profile, token, deadline());

    expect(led.complete).toBe(true);
    expect(led.rows).toHaveLength(1);
    expect(urls.filter((u) => u.includes('/magicubes/transactions'))).toHaveLength(1);
  });

  it('第一页读满且没有越过今天 → 翻第二页', async () => {
    const today = I.todayCN();
    const yesterday = I.todayCN(Date.now() - 86_400_000);
    pages = {
      1: Array.from({ length: 50 }, (_, i) => earn('interaction_like', today, i)),
      2: [earn('interaction_like', yesterday)],
    };

    const led = await I.ledger(profile, token, deadline());

    expect(urls.some((u) => u.includes('page=2'))).toBe(true);
    expect(led.complete).toBe(true);
  });

  it('两页都读满且没越过今天 → complete=false（不是「今天没发」）', async () => {
    const today = I.todayCN();
    pages = {
      1: Array.from({ length: 50 }, (_, i) => earn('interaction_like', today, i)),
      2: Array.from({ length: 50 }, (_, i) => earn('interaction_like', today, i)),
    };

    const led = await I.ledger(profile, token, deadline());
    expect(led.complete).toBe(false);
    expect(led.error).toBeUndefined();

    const out = await I.claim(profile, token, deadline());
    expect(out.outcome).toBe('failed');
    expect(out.message).toContain('超过两页');
    expect(touches).toBe(0);
  });

  it('请求失败 → failed 文案说的是读取失败，不是页满', async () => {
    failPage = 1;
    const out = await I.claim(profile, token, deadline());
    expect(out.outcome).toBe('failed');
    expect(out.message).toContain('账单读取失败');
    expect(out.message).not.toContain('超过两页');
    expect(touches).toBe(0);
  });
});

describe('24h 冷却：算「暂不可领」，不算失败', () => {
  const BJT_NOW = new Date('2026-11-28T06:00:00Z'); // 北京 14:00

  it('昨天 20:00 领过、今天有别的流水 → ineligible，不触碰 login/info', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BJT_NOW);
    const today = I.todayCN();
    const yesterday = I.todayCN(Date.now() - 86_400_000);
    pages = {
      1: [
        earn('interaction_like', today),
        { rule_key: 'daily_active', total_amount: 200, type: 'EARN', gmt_created: `${yesterday} 20:00:00` },
        earn('interaction_like', yesterday),
      ],
    };

    const led = await I.ledger(profile, token, deadline());
    expect(led.complete).toBe(true);
    expect(led.cooldown?.message).toContain('24 小时冷却期');

    const out = await I.claim(profile, token, deadline());
    expect(out.outcome).toBe('ineligible');
    expect(touches).toBe(0);
  });

  it('今天没有任何 EARN 流水 → 不判冷却（更像会话失效）', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BJT_NOW);
    const yesterday = I.todayCN(Date.now() - 86_400_000);
    const lastMs = Date.parse(`${yesterday}T20:00:00+08:00`);
    const lastDaily = {
      day: yesterday,
      ms: I.createdMs({ gmt_created: bjtStamp(lastMs) }),
      raw: { gmt_created: bjtStamp(lastMs) },
    };
    expect(I.cooldownOf(I.todayCN(), [], lastDaily)).toBeNull();
  });

  it('上次到账超过 24 小时 → 不判冷却', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BJT_NOW);
    const oldMs = Date.parse('2026-11-26T20:00:00+08:00');
    const lastDaily = {
      day: '2026-11-26',
      ms: I.createdMs({ gmt_created: bjtStamp(oldMs) }),
      raw: { gmt_created: bjtStamp(oldMs) },
    };
    expect(I.cooldownOf(I.todayCN(), [earn('interaction_like', I.todayCN())], lastDaily)).toBeNull();
  });
});
