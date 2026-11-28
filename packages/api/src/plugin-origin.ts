/**
 * 安装来源的记录与展示（D-62）。
 *
 * 从 `plugin-install-routes.ts` 抽出来有两个实在的理由：
 * ① 那个文件贴着 800 行门禁，而这段是纯函数、无状态；
 * ② 「什么算合法来源」需要被独立测 —— 它是更新检查的**唯一输入**，
 *    判错方向不是"少个字段"，而是日后去比对**另一个插件**的上游，
 *    然后给出一个看起来确凿、实则无关的「有更新」。
 */
import type { PluginManifest } from '@airouter/contracts';
import { PACKAGE_RE, VERSION_RE } from './plugin-marketplace-routes';

export type PluginOrigin = NonNullable<PluginManifest['origin']>;

/**
 * 从安装请求体解析来源。
 *
 * ── 缺失或非法一律当"手动上传"（返回 undefined）──
 * 不抛错：手装 `.mjs` 是完全正常的用法，它只是没有上游可比。
 * 报错会把一条合法路径堵死。
 *
 * ── 非法包名不"修正"，直接丢弃 ──
 * 修正（比如剥掉非法字符）会让它指向一个可能存在的**别的**包，
 * 于是更新检查开始比对不相干的上游。丢弃的后果只是"无法检查"，
 * 那是个诚实的结论。
 */
export function parseOrigin(body: Record<string, unknown>, now: string): PluginOrigin | undefined {
  const pkg = typeof body.package === 'string' ? body.package.trim() : '';
  if (!PACKAGE_RE.test(pkg)) return undefined;
  const v = typeof body.npmVersion === 'string' && VERSION_RE.test(body.npmVersion)
    ? body.npmVersion
    : null;
  return {
    package: pkg,
    /** 只有明确说 github 才记 github；未知一律先记 npm（可被后续检查纠正） */
    channel: body.channel === 'github' ? 'github' : 'npm',
    npmVersion: v,
    installedAt: now,
  };
}
