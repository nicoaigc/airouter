/**
 * 插件更新检查的存档读取（每日自动检查的结论）。
 *
 * ── 为什么单独成文件 ──
 * client.ts 贴着 800 行门禁，而这个端点只有插件页的状态组合式函数用。
 * 与 plugin-checkin.ts / catalog-admin.ts 同一套拆法：只依赖 request，不成环。
 *
 * 这是**只读、不联网**的：服务端返回最近一次检查的存档，
 * 打开插件页就能看到「可升级」标记，不必等人点「检查更新」。
 */
import { request } from './client';
import type { PluginUpdateCheck } from './update-types';

export function pluginUpdateStatus(): Promise<PluginUpdateCheck> {
  return request<PluginUpdateCheck>('/plugins/updates/status');
}
