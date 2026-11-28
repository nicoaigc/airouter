/**
 * 账户级熔断策略快照装配（从 app.ts 拆出，那份贴着 800 行门禁）。
 *
 * `decide()` 必须是同步的（半开探测闸门依赖这点），所以不能到请求时再查库：
 * 启动时把每把 Key 的账户策略读成内存 Map，管理面写操作后刷新同一份快照。
 * 没配策略的 Key 不在 Map 里，自动回退全局默认。
 *
 * 刷新只换 resolver 的快照，**不重建 breaker** —— 重建会清掉正在冻结的
 * 状态，等于用户改一次配置就把全站熔断偷偷重置了。
 */
import type { FastifyInstance } from 'fastify';
import { circuitPolicyFromConfig, createCircuitBreaker } from '@airouter/core';
import type { CircuitBreaker, CircuitPolicy } from '@airouter/core';
import { listCircuitPolicyByKey, type Database } from '@airouter/storage';

/**
 * 熔断器全进程共用一份实例。
 *
 * 原先只在 options 传入时才共用，不传时两个 register* 各自 new 一个 ——
 * 而 Anthropic 入口的注释明确写着「必须共用」。实际行为与注释相反：
 * OpenAI 侧熔断了，Anthropic 侧还在打同一个 Key，熔断形同虚设。
 *
 * 定义在 buildApp 顶层同样是有意的：数据面注入与 /circuits 只读端点
 * 必须引用同一份实例，否则管理页展示的冻结状态和实际选路对不上。
 */
export function setupCircuitBreaker(
  app: FastifyInstance,
  injected: CircuitBreaker | undefined,
  database: Database | undefined,
): { breaker: CircuitBreaker; refresh: () => Promise<void> } {
  const breaker = injected ?? createCircuitBreaker();
  /** 暴露给管理面：策略变严后必须能看出「哪些 Key 被冻、还要等多久」 */
  app.decorate('circuitBreaker', breaker);
  return { breaker, refresh: createCircuitPolicyLoader(breaker, database) };
}

export function createCircuitPolicyLoader(
  breaker: CircuitBreaker,
  database: Database | undefined,
): () => Promise<void> {
  return async () => {
    if (!database) {
      breaker.setPolicyResolver(undefined);
      return;
    }
    const byKey = await listCircuitPolicyByKey(database);
    const policies = new Map<string, CircuitPolicy>();
    for (const [keyPk, config] of byKey) {
      policies.set(keyPk, circuitPolicyFromConfig(config));
    }
    breaker.setPolicyResolver((keyPk) => policies.get(keyPk));
  };
}
