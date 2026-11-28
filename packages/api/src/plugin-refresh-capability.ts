/**
 * 「到期后能否真的自动续期」的能力判定（账号视图 / 凭据状态共用）。
 *
 * ── 为什么不能只看 refresh token ──
 * 凭据摘要的 `autoRenewable` 只说明"库里有 refresh token"。真正的续期
 * 还要满足插件该 provider 的实例实现了 `auth.refresh`：投递前
 * `preparePluginDispatch` 在剩余寿命不足 60s 时调 `refreshRuntimeAuth`，
 * 后者取不到钩子就直接返回 undefined，最终走到 `refresh_failed`。
 * 界面若只凭 token 就说"会自动续期"，会把真正需要重新登录的账号
 * 误判成可自愈 —— 这是比标签颜色更贵的错误。
 *
 * ── 为什么按 provider 严格取实例 ──
 * `refreshRuntimeAuth` 只认 `perProvider.get(provider) ?? null`，不回退到
 * 整包第一个实例（那个只给 `config()` 这类整包调用用）。这里若回退，
 * 会把"投递时根本拿不到实例"的账号标成可续期。
 */
import type { RuntimePluginRegistry } from '@airouter/plugins';

export function refreshCapable(
  registry: RuntimePluginRegistry | undefined,
  pluginId: string,
  provider: string | null | undefined,
): boolean {
  if (!registry || !provider) return false;
  const entry = registry.get(pluginId);
  if (!entry?.plugin) return false;
  const instance = entry.plugin.perProvider.get(provider) ?? null;
  return typeof instance?.auth?.refresh === 'function';
}
