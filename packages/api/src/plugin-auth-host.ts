/**
 * 插件宿主回调的**唯一**构造点。
 *
 * ── 为什么必须只有一处 ──
 * 启动加载（`loadRuntimePluginsFromDir`）与 D-38 热加载（`createPluginHotLoader`）
 * 都会拿到这个 host。两处各写一份 `auth.set` 的后果是：插件续期时写进不同的
 * 槽位口径，而差别只会在 refresh token 轮换之后才暴露 —— 那时现象是
 * "重启后必须重新登录"，很难反查到这里。
 *
 * ── slot 从哪来 ──
 * `client.auth.set(provider, auth)` 的参数里没有账号信息，靠 D-37 引入的
 * 异步上下文（`pluginSlotContext`）把「当前正在执行的是哪个账号」带下来。
 * 没有上下文（例如插件在启动阶段自己回写）才回落到 `default`。
 */
import type { RuntimePluginRegistry } from '@airouter/plugins';
import {
  DEFAULT_PLUGIN_SLOT,
  setPluginCredential,
  type Database,
} from '@airouter/storage';
import { pluginSlotContext } from './plugin-slot-context';

export interface PluginAuthHost {
  auth: { set: (provider: string, auth: Record<string, unknown>) => Promise<void> };
}

export interface PluginAuthHostOptions {
  db: Database;
  runtimeRegistry: RuntimePluginRegistry;
  log: { warn: (obj: Record<string, unknown>, msg: string) => void };
}

export function createPluginAuthHost(opts: PluginAuthHostOptions): PluginAuthHost {
  return {
    auth: {
      set: async (provider, auth) => {
        /**
         * 通过 provider 反查插件 id：插件的 `auth.set` 只知道自己叫什么 provider。
         * 查不到时**静默丢弃**是错的 —— 那会让"续期成功了但没存下来"
         * 变成一件无声无息的事，下次过期才发现。记 warn。
         */
        const found = opts.runtimeRegistry.findByProvider(provider);
        if (!found) {
          opts.log.warn({ provider }, '[plugins] runtime plugin called auth.set for unknown provider');
          return;
        }
        const a = auth as Record<string, unknown>;
        await setPluginCredential(opts.db, {
          pluginId: found.entry.id,
          provider,
          slot: pluginSlotContext.getStore() ?? DEFAULT_PLUGIN_SLOT,
          accessToken: String(a.access ?? ''),
          refreshToken: (a.refresh as string | undefined) ?? null,
          expiresAt: typeof a.expires === 'number' ? a.expires : null,
          accountId: (a.accountId as string | undefined) ?? null,
          meta: null,
        });
      },
    },
  };
}
