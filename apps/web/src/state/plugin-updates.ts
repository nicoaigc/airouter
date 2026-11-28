/**
 * 插件更新检查的状态与动作（D-62）。
 *
 * ── 为什么抽成组合式函数 ──
 * `PluginsView.vue` 贴着 800 行门禁，而这段逻辑**自成一体**：结论按 id 存、
 * 服务端每天查一次、人也可以随时点一下强制重查。它与页面其余部分
 * （启用授权、账号抽屉、状态筛选）没有交集，抽出来后两边都更好读。
 *
 * ── 为什么不放进 `PluginSummary` ──
 * `PluginSummary` 描述"本机现在是什么状态"（后端事实）；
 * 这里是"去上游比对过一次"的结论（带时效的信息）。混在一起会让刷新页面
 * 看起来像"更新消失了"——其实只是客户端还没读到存档。
 */
import { computed, ref } from 'vue';
import { api, ApiError, type PluginUpdateInfo } from '../api/client';
import { pluginUpdateStatus } from '../api/plugin-update-status';
import { toast } from '../state/ui';

export function usePluginUpdates() {
  const byId = ref<Record<string, PluginUpdateInfo>>({});
  const checking = ref(false);
  /** 上次检查的时间（ISO），用于在页面上说明"这些结论有多旧" */
  const checkedAt = ref<string | null>(null);

  /** 有更新的插件数；页头拿它做提示 */
  const updateCount = computed(
    () => Object.values(byId.value).filter((x) => x.verdict === 'update_available').length,
  );

  /**
   * 打开页面先读服务端的存档（每日后台检查的结果）。
   *
   * ── 为什么不在这里直接检查 ──
   * 页面每次打开都联网检查会让插件页变慢，而且多个标签页会重复打上游。
   * 服务端已经每天查一次并落库，这里只读结论。
   * 读不到（无库/端点异常）时静默降级为"没检查过"—— 手动按钮仍可用，
   * 不该为一次辅助读取弹错误提示。
   */
  async function loadStatus(): Promise<void> {
    try {
      const r = await pluginUpdateStatus();
      const next: Record<string, PluginUpdateInfo> = {};
      for (const info of r.results) next[info.pluginId] = info;
      byId.value = next;
      checkedAt.value = r.checkedAt;
    } catch { /* 存档读不到就等用户手动检查 */ }
  }
  void loadStatus();

  async function check(ids?: string[]): Promise<void> {
    checking.value = true;
    try {
      const r = await api.pluginCheckUpdates(ids);
      const next: Record<string, PluginUpdateInfo> = {};
      for (const info of r.results) next[info.pluginId] = info;
      byId.value = next;
      checkedAt.value = r.checkedAt;

      /**
       * 三种结果给三种提示，**不合并**：
       * 「没查到」和「已是最新」在界面上都表现为"没有更新"，
       * 但前者要人去查网络，后者可以放心。
       */
      const unknown = r.results.filter((x) => x.verdict === 'unknown').length;
      if (r.updatesAvailable > 0) {
        toast(`发现 ${r.updatesAvailable} 个插件有更新`, 'info', 6000);
      } else if (unknown > 0) {
        toast(`${unknown} 个插件未能判定（上游取不到），不等于已是最新`, 'bad', 8000);
      } else {
        toast('全部已是最新', 'info', 4000);
      }
    } catch (e) {
      toast(e instanceof ApiError ? e.display : String(e), 'bad');
    } finally {
      checking.value = false;
    }
  }

  /** 取某个插件的结论；没检查过返回 null（调用方据此决定不渲染） */
  function of(pluginId: string): PluginUpdateInfo | null {
    return byId.value[pluginId] ?? null;
  }

  /** 插件被覆盖安装后，旧结论立即作废 —— 否则界面会继续说"有更新" */
  function forget(pluginId: string): void {
    const next = { ...byId.value };
    delete next[pluginId];
    byId.value = next;
  }

  return { byId, checking, checkedAt, updateCount, check, of, forget };
}
