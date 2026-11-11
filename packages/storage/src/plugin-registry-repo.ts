/**
 * 插件授权源仓储（REQ-10）。
 *
 * ── 为什么这个文件是「授权源语义的唯一来源」──
 * 授权这件事原来有两个可能的地方：`RUNTIME_PLUGINS` 环境变量（服务启动时读）
 * 与 `plugin_registry` 表（界面写）。两处并存时**必须**选一个权威 ——
 * 于是 `resolveEnabledPluginIds` 是本仓库里唯一允许合并这两者的函数，
 * 其它任何地方都不得自己拼一个"既看库又看 env"的集合。
 *
 * ── 为什么不能放 `@airouter/plugins` ──
 * `scripts/check-package-boundaries.mjs` 硬断言 `plugins` 不得依赖 `storage`
 * （plugins 是纯领域逻辑，不该知道数据库长什么样）。所以虽然这条策略在
 * 语义上属于插件领域，物理位置只能在这里。这一条不是风格问题：
 * 该依赖一旦成立，"插件领域逻辑"就再也不能在没有数据库的地方被复用。
 */
import { eq } from 'drizzle-orm';
import { pluginRegistry } from './schema';
import type { Database } from './db';

/** `plugin_registry` 的一行（六列，与迁移一一对应） */
export interface PluginRegistryRow {
  pluginId: string;
  version: string;
  /** 清单 `permissions` 原样，四个字段；不夹带其它信息 */
  permissions: Record<string, unknown>;
  enabled: boolean;
  /** 入口文件 sha256 的前 16 位（与运行时 `pinnedSha256` 同源） */
  fingerprint: string | null;
  enabledAt: Date | null;
}

export interface EnabledResolution {
  /** 最终加载集合（**DB 覆盖 env**，非并集） */
  enabled: Set<string>;
  /** env 列了、DB 无行 —— 采纳，待加载成功后回填 */
  backfill: string[];
  /** env 列了但 DB 明确 `enabled=false` —— 不加载，启动 warn */
  shadowed: string[];
}

/**
 * 求解本次启动要加载哪些运行时插件。
 *
 * ── 表里写得很清楚，但值得再讲一遍为什么不是并集 ──
 * 并集下会出现这条链：界面点「停用」→ DB 写 `enabled=false` → 使用者以为
 * 执行权限已撤销 → 重启 → env 里那行还在 → **插件又活了**。
 * 也就是说"撤销"是假的，而使用者没有任何办法从界面上发现这一点
 * （界面读的是 DB，会一直显示已停用）。这是本需求里唯一一处安全语义，
 * 因此整个仓库只允许这一个地方做合并，且必须是**覆盖**。
 *
 * 三态里的 `backfill` 与 `shadowed` 不是"顺带返回的信息"：
 *  - `backfill`：env 列了但库里没行 —— 采纳并回填，使下次 DB 权威。
 *    不回填的话，这条老配置会永远停留在"每次启动都靠 env 施舍"的状态，
 *    `RUNTIME_PLUGINS` 也就永远删不掉。
 *  - `shadowed`：env 列了但库里**明确**是 false —— 必须 warn。
 *    静默忽略会让"我明明写在 RUNTIME_PLUGINS 里"变成一条查不到的疑问。
 */
export async function resolveEnabledPluginIds(
  db: Database,
  envIds: string[],
): Promise<EnabledResolution> {
  const rows = await db.select().from(pluginRegistry);

  const byId = new Map(rows.map((r) => [r.pluginId, r]));
  const enabled = new Set<string>();
  const backfill: string[] = [];
  const shadowed: string[] = [];

  /* 先按 DB 走：有行就以行为准，env 只在"库里根本没这一行"时才有话语权 */
  for (const row of rows) {
    if (row.enabled) enabled.add(row.pluginId);
  }

  for (const id of [...new Set(envIds)].filter((x) => x !== '')) {
    const row = byId.get(id);
    if (!row) {
      backfill.push(id);
      enabled.add(id);
      continue;
    }
    /**
     * 有行且 `enabled=true` → 已在 enabled 里，这里什么都不做。
     * 有行且 `enabled=false` → **不能**加进 enabled，且要能被 warn 出来。
     */
    if (!row.enabled) shadowed.push(id);
  }

  return { enabled, backfill, shadowed };
}

/**
 * 加载成功后回填（拿磁盘清单的真实 version / permissions，不猜）。
 *
 * ── 为什么必须在"加载之后"调 ──
 * 只有加载完才知道磁盘上那份清单真实的 version 与 permissions。在加载前
 * 回填就只能猜（或写空），而猜出来的 `permissions` 会直接进
 * `plugin_registry.permissions`，成为界面上展示/比对的一部分 ——
 * 那是一条"库里写的和磁盘不一样"的静默缺陷。
 *
 * 只写 `enabled=true` 与 `enabled_at`：`fingerprint` 由调用方给出的是
 * 入口哈希前 16 位，与运行时钉的值同源，可直接比对（REQ-21）。
 */
export async function backfillPluginRegistry(
  db: Database,
  rows: Array<{ id: string; version: string; permissions: Record<string, unknown>; fingerprint: string }>,
): Promise<number> {
  if (rows.length === 0) return 0;
  const now = new Date();
  for (const r of rows) {
    await db
      .insert(pluginRegistry)
      .values({
        pluginId: r.id,
        version: r.version,
        permissions: r.permissions,
        enabled: true,
        fingerprint: r.fingerprint,
        enabledAt: now,
      })
      /**
       * 回填是"补一行"而不是"强制改状态"：若并发地有人在界面上刚停用了它，
       * 覆盖成 true 会让那次停用凭空失效。所以冲突时**只在库行仍是 enabled**
       * 的语义下更新版本信息，不把 false 拉回 true。
       */
      .onConflictDoUpdate({
        target: pluginRegistry.pluginId,
        set: {
          version: r.version,
          permissions: r.permissions,
          fingerprint: r.fingerprint,
        },
      });
  }
  return rows.length;
}

/**
 * 写入/覆盖一行（安装与启用都走这里）。
 *
 * 用 upsert 而不是 insert-or-update 两条路：安装（覆盖）与启用都需要
 * "有则改、无则建"，写成两步会在并发下变成两个都 insert，撞主键报错。
 */
export async function upsertPluginRegistry(db: Database, row: PluginRegistryRow): Promise<void> {
  const values = {
    pluginId: row.pluginId,
    version: row.version,
    permissions: row.permissions,
    enabled: row.enabled,
    fingerprint: row.fingerprint,
    enabledAt: row.enabledAt,
  };
  await db
    .insert(pluginRegistry)
    .values(values)
    .onConflictDoUpdate({
      target: pluginRegistry.pluginId,
      set: {
        version: values.version,
        permissions: values.permissions,
        enabled: values.enabled,
        fingerprint: values.fingerprint,
        enabledAt: values.enabledAt,
      },
    });
}

/**
 * 删一行（卸载）。
 *
 * 返回受影响行数，让调用方能区分"删掉了"和"本来就没有" ——
 * 后者在卸载路径上意味着"库里早就没这行了"，值得记进日志而不是当成功。
 */
export async function deletePluginRegistry(db: Database, pluginId: string): Promise<number> {
  const rows = await db
    .delete(pluginRegistry)
    .where(eq(pluginRegistry.pluginId, pluginId))
    .returning({ id: pluginRegistry.pluginId });
  return rows.length;
}

/** 全部行。管理面列表与启动指纹校验都要它 */
export async function listPluginRegistry(db: Database): Promise<PluginRegistryRow[]> {
  const rows = await db.select().from(pluginRegistry);
  return rows.map((r) => ({
    pluginId: r.pluginId,
    version: r.version,
    permissions: (r.permissions as Record<string, unknown> | null) ?? {},
    enabled: r.enabled,
    fingerprint: r.fingerprint,
    enabledAt: r.enabledAt,
  }));
}
