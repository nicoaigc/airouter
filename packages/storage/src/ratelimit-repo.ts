/**
 * 限流策略的持久化与加载（FR-13 的"表驱动"部分）。
 *
 * 策略存在 `provider_types.config` 的 JSON 里，形状：
 *
 *   { "window_seconds": 18000, "max_requests": 1500 }
 *
 * 为什么用 JSON 而不是加列：限流参数将来可能扩（按 token 计、
 * 按并发计），每加一个维度就加一列会让这张表变成宽表，
 * 而它同时还要存别的策略配置（认证风格等）。
 */
import { eq } from 'drizzle-orm';
import type { Database } from './db';
import { providerTypes } from './schema';
import { parseRateLimitConfig, type RateLimitConfig } from '@airouter/core';

export interface LoadedRateLimit {
  typeKey: string;
  config: RateLimitConfig;
}

/**
 * 读出全部限流策略。
 *
 * 只挑 `strategy_type` 属于三类限流策略的行 —— 表里还存着别的策略类型
 * （如 auth 风格），一律读出来会让限流器拿到无意义的配置。
 *
 * 解析失败的条目**跳过并返回，不抛错**：一条坏配置不该让服务起不来。
 * 调用方拿到 `skipped` 后应当记日志，否则"配了但不生效"会无声无息。
 */
export async function loadRateLimitStrategies(db: Database): Promise<{
  loaded: LoadedRateLimit[];
  skipped: Array<{ typeKey: string; reason: string }>;
}> {
  const rows = await db
    .select({
      typeKey: providerTypes.typeKey,
      strategyType: providerTypes.strategyType,
      config: providerTypes.config,
    })
    .from(providerTypes);

  const loaded: LoadedRateLimit[] = [];
  const skipped: Array<{ typeKey: string; reason: string }> = [];

  for (const r of rows) {
    const parsed = parseRateLimitConfig(r.typeKey, r.strategyType, r.config);
    if (parsed) {
      loaded.push({ typeKey: r.typeKey, config: parsed });
    } else if (['fixed_window', 'fixed_window_per_model', 'header_based'].includes(r.strategyType)) {
      /**
       * 只对"本意是限流但配错了"的行报 skipped。
       * 其他策略类型（如 auth）本来就不是限流配置，不算跳过 ——
       * 否则每次启动都会刷一堆无意义的告警，真问题被淹没。
       */
      skipped.push({
        typeKey: r.typeKey,
        reason: 'window_seconds 或 max_requests 缺失/非法',
      });
    }
  }

  return { loaded, skipped };
}

/** 写一条限流策略（管理面用） */
export async function upsertRateLimitStrategy(
  db: Database,
  input: { typeKey: string; strategyType: RateLimitConfig['strategy']; windowSeconds: number; maxRequests: number },
): Promise<void> {
  const config = {
    window_seconds: input.windowSeconds,
    max_requests: input.maxRequests,
  };

  const existing = await db
    .select({ typeKey: providerTypes.typeKey })
    .from(providerTypes)
    .where(eq(providerTypes.typeKey, input.typeKey))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(providerTypes)
      .set({ strategyType: input.strategyType, config })
      .where(eq(providerTypes.typeKey, input.typeKey));
    return;
  }

  await db.insert(providerTypes).values({
    typeKey: input.typeKey,
    strategyType: input.strategyType,
    config,
    builtIn: false,
  });
}
