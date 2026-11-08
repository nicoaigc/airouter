/**
 * 插件加载器（FR-23）。
 *
 * ── 一条不可协商的边界 ──
 *
 * 这个文件**只从本机目录读插件清单，从不主动去磁盘上"找"凭据**。
 *
 * 自动发现（扫描 `~/.cursor`、`~/.config/github-copilot` 等目录）
 * 是最容易被做出来的"贴心功能"，也是最危险的一个：
 * 它在用户没有明确知道"要读哪些文件"的情况下，先把本机凭据
 * 摸了一遍。PRD 对此写得很清楚 —— 自动发现默认关闭，
 * 显式授权时必须列出将读取的路径（A-01 / Q-14 / Q-18）。
 *
 * 所以这里的顺序是反的：**先声明、再授权、最后才读**。
 * 清单里写什么路径，就只读什么路径，一个字节都不多看。
 *
 * ── 加载失败绝不降级 ──
 * 一个清单缺 `permissions` 的插件必须被**拒绝**，而不是"用默认权限先跑起来"。
 * 降级放行等于把"权限声明"变成建议，那整套白名单就没意义了。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { PluginManifest } from '@airouter/contracts';
import { type PluginRegistry, validateManifest } from './registry';

export interface LoadReport {
  /** 成功注册的插件 id */
  loaded: string[];
  /** 被拒绝的文件与原因。**必须返回而不是只记日志** ——
   *  使用者需要知道"我放进去的插件为什么没出现" */
  rejected: Array<{ file: string; reason: string }>;
}

/**
 * 插件目录的默认位置。
 *
 * 刻意放在 `plugins/` 而不是 `~/.airouter/plugins`：
 * 前者在项目目录里，一眼能看见有哪些插件；
 * 后者藏在 home 下，使用者会忘了自己装过什么。
 *
 * 显式传入的路径优先，便于测试与将来的自定义位置。
 */
export const DEFAULT_PLUGIN_DIR = 'plugins';

/**
 * 从目录加载所有插件清单。
 *
 * 每个插件是一个子目录，内含 `manifest.json`。
 * 用子目录而不是散落的 json 文件：将来插件要带自己的代码时，
 * 目录结构不用改。
 */
export async function loadPluginsFromDir(
  registry: PluginRegistry,
  dir: string,
): Promise<LoadReport> {
  const loaded: string[] = [];
  const rejected: Array<{ file: string; reason: string }> = [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    /**
     * 目录不存在是**正常情况**（使用者没装任何插件）。
     * 报错会让"零插件"这个最常见的状态看起来像故障。
     */
    if (code === 'ENOENT') return { loaded, rejected };
    rejected.push({ file: dir, reason: `cannot read plugin dir: ${code ?? 'unknown'}` });
    return { loaded, rejected };
  }

  for (const entry of entries.sort()) {
    const manifestPath = join(dir, entry, 'manifest.json');

    let raw: string;
    try {
      raw = await readFile(manifestPath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      /**
       * 只有"子目录里确实有 manifest.json 但读不了"才算拒绝。
       * 目录里放了个 README 或 .gitkeep 时不该刷错误 ——
       * 那会让真正的清单错误淹没在噪音里。
       */
      if (code !== 'ENOENT') {
        rejected.push({ file: manifestPath, reason: `read failed: ${code ?? 'unknown'}` });
      }
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      rejected.push({ file: manifestPath, reason: 'invalid_json' });
      continue;
    }

    /**
     * 先做一次纯校验再注册，为的是拿到**具体原因**。
     * registry.register 只返回 boolean，报告回调里的字符串
     * 不适合直接给前端看（它是给人读日志的）。
     */
    const check = validateManifest(parsed);
    if (!check.ok) {
      rejected.push({ file: manifestPath, reason: check.reason });
      continue;
    }

    const ok = registry.register(parsed);
    if (ok) loaded.push(check.manifest.id);
    else rejected.push({ file: manifestPath, reason: 'registration_failed' });
  }

  return { loaded, rejected };
}

export type PathCheckResult =
  | { ok: true; absolutePath: string }
  | { ok: false; reason: 'path_not_declared' | 'escapes_declared_root' | 'empty_path' };

/**
 * 读取前的路径校验（FR-23 的运行时那一半）。
 *
 * 清单里声明的路径是**静态白名单**，但真正读取时必须再校验一次：
 * 一个声明了 `~/.cursor/` 的插件，如果传 `~/.cursor/../../../etc/passwd`，
 * 只按字符串前缀判断是拦不住的。所以这里做两件事：
 *
 *  1. 把相对路径与 `~` 展开成绝对路径
 *  2. 用 `resolve` 规范化后，检查结果是否仍在**某个声明路径之下**
 *
 * 第 2 步的关键是"规范化后再比较"：`../` 在规范化时就被吃掉了，
 * 所以规范化后的路径如果跑出了声明范围，说明这是一次越界尝试。
 */
export function checkReadablePath(
  requestedPath: string,
  declaredPaths: string[],
  homeDir: string,
): PathCheckResult {
  if (!requestedPath || requestedPath.trim() === '') {
    return { ok: false, reason: 'empty_path' };
  }

  const expand = (p: string): string => {
    if (p === '~') return homeDir;
    if (p.startsWith('~/') || p.startsWith('~\\')) return join(homeDir, p.slice(2));
    return p;
  };

  const target = resolve(expand(requestedPath));

  for (const decl of declaredPaths) {
    const root = resolve(expand(decl));

    /**
     * 判断"target 是否在 root 之下"。
     *
     * 两个细节：
     *  - 相等也算（插件可能声明的是单个文件，如 `~/.cursor/token.json`）
     *  - 必须带上分隔符再比较前缀，否则 `/a/bc` 会被误判为在 `/a/b` 之下
     */
    if (target === root) return { ok: true, absolutePath: target };
    if (target.startsWith(root.endsWith(sep) ? root : root + sep)) {
      return { ok: true, absolutePath: target };
    }
  }

  return { ok: false, reason: 'path_not_declared' };
}

/**
 * 校验出站域名是否在插件的白名单里（FR-23 的另一个运行时边界）。
 *
 * 清单里声明的 `allowedOutboundHosts` 是**唯一**允许访问的域名集合。
 * 不做后缀通配（`*.example.com`）—— 通配看起来方便，
 * 但一旦插件声明 `*.com` 就等于不限。精确匹配更好审。
 */
export function checkOutboundHost(
  host: string,
  allowedHosts: string[],
): { ok: boolean; reason?: 'host_not_allowed' } {
  const normalized = host.toLowerCase().replace(/:\d+$/, '');
  const ok = allowedHosts.some((h) => h.toLowerCase() === normalized);
  return ok ? { ok: true } : { ok: false, reason: 'host_not_allowed' };
}

/** 供管理面展示：插件的声明路径（已展开为绝对路径，但仍需授权才可读） */
export function describeDeclaredPaths(manifest: PluginManifest, homeDir: string): string[] {
  return manifest.permissions.readablePaths.map((p) => {
    if (p === '~') return homeDir;
    if (p.startsWith('~/') || p.startsWith('~\\')) return join(homeDir, p.slice(2));
    return resolve(p);
  });
}
