/**
 * 插件凭据的后台自动续期。
 *
 * ── 为什么不能只靠投递前续期 ──
 * 原来的 `preparePluginDispatch` 只在真正发请求、且剩余寿命不足 60 秒时才续。
 * 对没有流量的账号，凭据会一直停在"已过期"的落库快照：界面显示「待续期」，
 * 使用者以为续期坏了；而一次性 refresh token 在长期放置后更容易被上游作废。
 * 这里加一条独立的定时通道：每分钟扫一次，提前 10 分钟续期并落库。
 * 投递前的兜底保留 —— 后台没来得及跑或刚冷启动时仍要保证请求可用。
 *
 * ── 为什么必须绑定账号槽位 ──
 * 插件的 `auth.refresh` 可能自己回调 `client.auth.set`（meoo 就是这样），
 * 那个回调不带账号信息，只认 `pluginSlotContext`。这里显式包住调用，
 * 并且落库也用同一个 slot；否则一次成功的续期会把 token 写进 `default`，
 * 把一次性 refresh token 作废（详见 catalog-slot-writeback.test.ts）。
 *
 * ── 单飞 ──
 * 同一 (plugin, provider, slot) 同时只允许一次续期在途。插件内部大多也有
 * refresh token 级单飞，但那是插件私有的；宿主这一层再挡一次，避免多个
 * 调度轮次或手工触发把同一枚一次性 token 连花两次。
 */
import {
  getPluginCredential,
  listAllPluginCredentials,
  normalizeExpiresAt,
  setPluginCredential,
  type Database,
} from '@airouter/storage';
import { refreshRuntimeAuth, toRuntimeAuth, type RuntimePluginRegistry } from '@airouter/plugins';
import { recordAutoRefreshTrace } from './plugin-activity-log';
import { pluginSlotContext } from './plugin-slot-context';

/** 提前多久续期。比投递前的 60 秒大得多，给后台调度留足重试窗口 */
export const DEFAULT_AUTO_REFRESH_AHEAD_MS = 10 * 60 * 1000;
/** 扫描周期 */
export const DEFAULT_AUTO_REFRESH_INTERVAL_MS = 60 * 1000;
/** 启动后多久跑第一轮，避开冷启动 */
export const DEFAULT_AUTO_REFRESH_INITIAL_DELAY_MS = 30 * 1000;

export interface AutoRefreshLogger {
  /** 成功也要有日志：否则「后台到底跑没跑」只能靠猜 */
  info?: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface AutoRefreshResult {
  /** 扫描到的凭据总数 */
  checked: number;
  refreshed: number;
  failed: number;
  /** 不需要续 / 没能力续 / 插件没加载 */
  skipped: number;
}

export interface RunAutoRefreshOptions {
  db: Database;
  registry: RuntimePluginRegistry;
  now?: () => number;
  aheadMs?: number;
  logger?: AutoRefreshLogger;
}

/** 跨轮次共享：同一凭据不并发续期 */
const inFlight = new Set<string>();

function keyOf(pluginId: string, provider: string, slot: string): string {
  return `${pluginId}\u0000${provider}\u0000${slot}`;
}

/**
 * 续期回来的 auth → 写回 meta。
 *
 * 与 `plugin-auth-host.ts` 同一判据：只把辅助字段并进 meta，
 * token/过期/类型这些显式列由调用方写，不复制进 meta 里造成两份真相。
 */
function mergedMetaOf(
  prev: Record<string, unknown> | null,
  next: Record<string, unknown>,
): Record<string, unknown> | null {
  const { metadata, ...rest } = next;
  const extra: Record<string, unknown> = { ...rest };
  for (const k of ['access', 'key', 'refresh', 'expires', 'accountId', 'type']) delete extra[k];
  if (metadata !== null && typeof metadata === 'object') extra.metadata = metadata;
  const merged = { ...(prev ?? {}), ...extra };
  return Object.keys(merged).length > 0 ? merged : null;
}

/** 扫一遍全部插件凭据，把临近到期的可续期凭据续上 */
export async function runPluginCredentialAutoRefresh(
  opts: RunAutoRefreshOptions,
): Promise<AutoRefreshResult> {
  const now = opts.now ?? Date.now;
  const ahead = opts.aheadMs ?? DEFAULT_AUTO_REFRESH_AHEAD_MS;
  const result: AutoRefreshResult = { checked: 0, refreshed: 0, failed: 0, skipped: 0 };
  const rows = await listAllPluginCredentials(opts.db);

  for (const row of rows) {
    result.checked += 1;
    if (!row.hasAccess || !row.hasRefresh) { result.skipped += 1; continue; }
    const expires = row.expiresAt === null ? null : Date.parse(row.expiresAt);
    if (expires === null || !Number.isFinite(expires) || expires - now() > ahead) {
      result.skipped += 1;
      continue;
    }

    const plugin = opts.registry.get(row.pluginId)?.plugin ?? null;
    if (!plugin) { result.skipped += 1; continue; }
    const inst = plugin.perProvider.get(row.provider) ?? null;
    if (typeof inst?.auth?.refresh !== 'function') { result.skipped += 1; continue; }

    const key = keyOf(row.pluginId, row.provider, row.slot);
    if (inFlight.has(key)) { result.skipped += 1; continue; }
    inFlight.add(key);

    /** 成功统一收口：计数 + 留痕 + 日志，两条成功分支不会漏掉其中一条 */
    const markRefreshed = async (): Promise<void> => {
      result.refreshed += 1;
      await recordAutoRefreshTrace(opts.db, {
        pluginId: row.pluginId,
        provider: row.provider,
        slot: row.slot,
        ok: true,
      });
      opts.logger?.info?.(
        { pluginId: row.pluginId, provider: row.provider, slot: row.slot },
        'plugin credential auto-refreshed',
      );
    };

    try {
      const before = await getPluginCredential(opts.db, row.pluginId, row.provider, row.slot);
      if (!before) { result.skipped += 1; continue; }
      const beforeExp = normalizeExpiresAt(before.expiresAt);
      if (beforeExp === null || beforeExp - now() > ahead) { result.skipped += 1; continue; }

      const auth = toRuntimeAuth(before);
      const next = await pluginSlotContext.run(
        row.slot,
        () => refreshRuntimeAuth(plugin, auth, row.provider),
      );

      /** 插件 refresh 自己落过库就尊重它，不拿返回值覆盖刚写好的新凭据 */
      const after = await getPluginCredential(opts.db, row.pluginId, row.provider, row.slot);
      if (after && after.updatedAt.getTime() > before.updatedAt.getTime()) {
        await markRefreshed();
        continue;
      }
      if (!next) { result.skipped += 1; continue; }

      await setPluginCredential(opts.db, {
        pluginId: row.pluginId,
        provider: row.provider,
        slot: row.slot,
        accessToken: String(next.access ?? next.key ?? ''),
        refreshToken: (next.refresh as string | undefined) ?? null,
        expiresAt: typeof next.expires === 'number' ? next.expires : before.expiresAt,
        accountId: (next.accountId as string | undefined) ?? before.accountId ?? null,
        meta: mergedMetaOf(before.meta, next as Record<string, unknown>),
      });
      await markRefreshed();
    } catch (err) {
      result.failed += 1;
      await recordAutoRefreshTrace(opts.db, {
        pluginId: row.pluginId,
        provider: row.provider,
        slot: row.slot,
        ok: false,
      });
      opts.logger?.warn(
        {
          pluginId: row.pluginId,
          provider: row.provider,
          slot: row.slot,
          err: err instanceof Error ? err.message : String(err),
        },
        'plugin credential auto-refresh failed; will retry next cycle',
      );
    } finally {
      inFlight.delete(key);
    }
  }
  return result;
}

export interface PluginAutoRefreshSchedulerOptions extends RunAutoRefreshOptions {
  intervalMs?: number;
  initialDelayMs?: number;
}

export interface PluginAutoRefreshScheduler {
  start: () => void;
  stop: () => void;
  /** 供手工触发与测试；不计入自动轮次 */
  tick: () => Promise<AutoRefreshResult>;
  runs: () => number;
}

/** 挂到 Fastify 生命周期；返回 null 表示被环境变量显式关掉 */
export function startPluginAutoRefresh(
  app: {
    log: AutoRefreshLogger;
    addHook: (name: 'onClose', fn: () => void) => void;
  },
  db: Database,
  runtimeRegistry: RuntimePluginRegistry,
): PluginAutoRefreshScheduler | null {
  if (process.env.AIROUTER_PLUGIN_AUTO_REFRESH === 'off') return null;
  const scheduler = createPluginAutoRefreshScheduler({
    db,
    registry: runtimeRegistry,
    logger: app.log,
  });
  app.addHook('onClose', () => { scheduler.stop(); });
  scheduler.start();
  return scheduler;
}

/**
 * 递归 setTimeout + unref：异步续期不能在上一轮没结束时叠下一轮，
 * 定时器也不能让进程关不掉。异常就地吞掉并留痕，失败照样排下一轮。
 */
export function createPluginAutoRefreshScheduler(
  opts: PluginAutoRefreshSchedulerOptions,
): PluginAutoRefreshScheduler {
  const interval = opts.intervalMs ?? DEFAULT_AUTO_REFRESH_INTERVAL_MS;
  const initial = opts.initialDelayMs ?? DEFAULT_AUTO_REFRESH_INITIAL_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let succeeded = 0;

  function schedule(delay: number): void {
    if (stopped) return;
    timer = setTimeout(() => void tick(), Math.max(0, delay));
    timer.unref?.();
  }

  async function tick(): Promise<AutoRefreshResult> {
    try {
      const r = await runPluginCredentialAutoRefresh(opts);
      succeeded += 1;
      if (r.failed > 0) {
        opts.logger?.warn({ failed: r.failed }, 'plugin credential auto-refresh had failures');
      }
      return r;
    } catch (err) {
      opts.logger?.error(
        { err: err instanceof Error ? err.message : String(err) },
        'plugin credential auto-refresh cycle failed; will retry next cycle',
      );
      return { checked: 0, refreshed: 0, failed: 1, skipped: 0 };
    } finally {
      schedule(interval);
    }
  }

  return {
    start: () => schedule(initial),
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    tick,
    runs: () => succeeded,
  };
}
