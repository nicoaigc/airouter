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
  getPluginCredential,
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
        const slot = pluginSlotContext.getStore() ?? DEFAULT_PLUGIN_SLOT;
        /**
         * 与 `persistLoginAuth` 保持同一判据（D-58）：api 系插件用 `key`，
         * oauth 系用 `access`。续期只走这里一条路，若不认 `key`，
         * 一次续期就会把可用 token 覆盖成空串 —— 比登录失败更难查，
         * 因为它在"本来能用"之后才发生。
         */
        const { metadata, ...rest } = a;
        const extra: Record<string, unknown> = { ...rest };
        delete extra.access;
        delete extra.key;
        delete extra.refresh;
        delete extra.expires;
        delete extra.accountId;
        delete extra.type;
        /**
         * 鉴权类型不在这里重算：它由**登录时**回来的是 `key` 还是 `access`
         * 决定，续期回来的形状通常两三种字段混在一起，现场判断只会飘。
         * 已有的 `authType` 由下面那次 meta 合并原样保留。
         */
        if (metadata !== undefined && metadata !== null) extra.metadata = metadata;

        /**
         * ── meta 必须与旧值合并，不能整体覆盖 ──
         *
         * 插件续期通常只回 `{ access, refresh, expires }`，此时 `extra` 是空的。
         * 若拿它直接落库，登录时存下的 `type`（api 系插件的 loader 靠它做守卫）
         * 与 `metadata`（账号面 Cookie 会话，额度/签到靠它）都会被抹掉 ——
         * 症状是"续期成功之后反而变成未登录"，而 token 明明是新的。
         *
         * 合并在**读-改-写**里做：这个回调本来就只处理单账号续期，
         * 且 `setPluginCredential` 的 refresh 覆盖规则已在 SQL 层防了并发，
         * 这里再加一层 CAS 收益不抵复杂度。
         */
        const prev = await getPluginCredential(opts.db, found.entry.id, provider, slot);
        const mergedMeta = { ...(prev?.meta ?? {}), ...extra };
        await setPluginCredential(opts.db, {
          pluginId: found.entry.id,
          provider,
          slot,
          accessToken: String(a.access ?? a.key ?? ''),
          refreshToken: (a.refresh as string | undefined) ?? null,
          expiresAt: typeof a.expires === 'number' ? a.expires : null,
          accountId: (a.accountId as string | undefined) ?? null,
          meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : null,
        });
      },
    },
  };
}
