/**
 * 插件路由里两处与「清单 → 账户」相关的纯工具。
 * 从 `plugin-routes.ts` 抽出来只是为了让那个文件留在 800 行门禁内；
 * 它们不持有状态、不碰数据库，单独放反而更好测。
 */
import type { PluginManifest } from '@airouter/contracts';

/**
 * 把 `id` 加进当前 `RUNTIME_PLUGINS`，返回可直接照抄的完整值。
 *
 * 为什么返回整个变量值而不是只返回 id：使用者要改的是**环境变量**，
 * 而它可能是逗号分隔的一串。只给 id 的话得自己拼、自己判断要不要加逗号，
 * 而这正是最容易出现 `autoclaw,,workbuddy` 或漏掉旧值的地方。
 *
 * 顺序保留已有项（人写的顺序通常有意义），新 id 追加到末尾。
 */
export function runtimeEnvWith(id: string): string {
  const raw = process.env.RUNTIME_PLUGINS ?? '';
  const ids = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.includes(id)) ids.push(id);
  return ids.join(',');
}

/**
 * 取运行时插件声明的第一个出站域名，拼成一个合法 URL。
 *
 * 账户行的 `openai_base_url` 是 NOT NULL 语义上的必需字段（候选展开会用
 * `if (!baseUrl) continue` 跳过空值账户），所以必须给一个**合法**占位。
 * 用插件自己声明的域名而不是编一个：万一某条路径真的用了它，
 * 请求仍落在插件声明过的范围内，不会意外打到一个无关的站点。
 */
export function firstDeclaredHost(manifest: PluginManifest): string | null {
  const host = manifest.permissions.allowedOutboundHosts[0];
  return host ? `https://${host}` : null;
}
