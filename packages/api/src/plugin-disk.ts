/**
 * 运行时插件的落盘层（REQ-06 / REQ-22 / E4）。
 *
 * ── 这个文件是唯一能毁数据的入口，所以校验单独成函数 ──
 * `DELETE /plugins/:id` 做的是**递归删除**。路径校验散落在各个 handler 里时，
 * 迟早有一个分支忘了 —— 而忘掉的那个分支恰好就是"删"。
 * 所以所有落盘/删除动作都必须先过 `assertSafePluginDir`。
 *
 * ── 为什么正则之外还要再比一次父目录 ──
 * `PLUGIN_ID_RE` 是白名单，但不构成结构性保证：`..` 本身能通过它
 * （`.` 在字母表里），且这个正则未来放宽字母表时没有编译期提示。
 * `resolve(root, id)` 之后 `startsWith(root + sep)` 才是结构性保证 ——
 * 它挡住 `plugins/../..`、`plugins/x/../../secret` 这类用相对路径跳出的写法，
 * 也挡住 `plugins/x-evil` 这种前缀相同的兄弟目录（故必须补 `sep`）。
 * 与 D-30 闸门①（`runtime.ts` 的 `isInsideDir`）同款双保险。
 */
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { assertPluginId } from '@airouter/plugins';

/** 落盘目录名。恒定 `index.mjs`，理由见 `plugin-source-scan.ts` 的 `buildRuntimeManifest` */
export const ENTRY_FILENAME = 'index.mjs';
export const MANIFEST_FILENAME = 'manifest.json';

/** 已安装插件的可读视图（只读，不含代码内容） */
export interface ExistingManifest {
  id: string;
  version: string;
  /** `manifest.runtime.sha256`（可能只是前 16 位，看当初怎么写的） */
  sha256: string | null;
  hosts: string[];
  providers: string[];
  entry: string | null;
}

export type SafeDirResult =
  | { ok: true; dir: string }
  | { ok: false; reason: 'install_bad_id' | 'install_reserved_id' | 'escapes_root' };

/**
 * 校验 id 并把插件目录解析成绝对路径。
 *
 * 两步都做（正则 + resolve 后比对），任一失败都不返回路径 ——
 * 返回一个"可能不安全"的路径给调用方去用，等于把校验变成建议。
 */
export function assertSafePluginDir(root: string, id: string): SafeDirResult {
  const check = assertPluginId(id);
  if (!check.ok) {
    return { ok: false, reason: check.reason === 'reserved_id' ? 'install_reserved_id' : 'install_bad_id' };
  }
  const dir = resolve(root, id);
  const base = resolve(root);
  if (dir === base || !dir.startsWith(base.endsWith(sep) ? base : base + sep)) {
    return { ok: false, reason: 'escapes_root' };
  }
  return { ok: true, dir };
}

/**
 * 读一个已安装插件的清单摘要。不存在返回 `null`（不是抛错）。
 *
 * 为什么不复用 `loadRuntimePluginsFromDir`：那个函数会**校验并加载**，
 * 而 preview 只需要"磁盘上现在是什么"。为了显示"已存在 / 旧哈希"而走一遍
 * 完整加载，等于让一次预检带上了 `import()` 的可能。
 *
 * 清单损坏时**不抛错**，返回 `{ corrupted: true }` 那一支 —— REQ-22 要求
 * "目录已存在但清单损坏 → 允许以覆盖方式修复"。抛错会把修复路径堵死。
 */
export async function readExistingManifest(
  root: string,
  id: string,
): Promise<ExistingManifest | null | { corrupted: true; id: string }> {
  const safe = assertSafePluginDir(root, id);
  if (!safe.ok) return null;

  const manifestPath = join(safe.dir, MANIFEST_FILENAME);
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { corrupted: true, id };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { corrupted: true, id };
  }
  const m = parsed as {
    id?: unknown;
    version?: unknown;
    permissions?: { allowedOutboundHosts?: unknown };
    runtime?: { sha256?: unknown; providers?: unknown; entry?: unknown };
  };
  const hosts = Array.isArray(m.permissions?.allowedOutboundHosts)
    ? (m.permissions.allowedOutboundHosts as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const providers = Array.isArray(m.runtime?.providers)
    ? (m.runtime.providers as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];

  return {
    /* 清单里的 id 可能是错的（外部手改过），但展示用磁盘名更可信 */
    id,
    version: typeof m.version === 'string' ? m.version : '0.0.0',
    sha256: typeof m.runtime?.sha256 === 'string' ? m.runtime.sha256 : null,
    hosts,
    providers,
    entry: typeof m.runtime?.entry === 'string' ? m.runtime.entry : null,
  };
}

/**
 * 列出磁盘上已安装的插件 id（有 `manifest.json` 的子目录）。
 *
 * 判据是"有清单文件"而不是"有目录"：写到一半失败留下的空目录不该被
 * 当成一个插件，否则界面会出现一条点开就 500 的条目。
 */
export async function listInstalledIds(root: string): Promise<string[]> {
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      const st = await stat(join(root, e.name, MANIFEST_FILENAME));
      if (st.isFile()) out.push(e.name);
    } catch {
      /* 没有清单 → 不是插件 */
    }
  }
  return out.sort();
}

/**
 * 原子落盘：先写临时目录，再 `rename` 成目标目录。
 *
 * ── 为什么不能直接往目标目录写 ──
 * 覆盖安装时，直接写会让"入口文件已换、清单还是旧的"存在一个可见窗口，
 * 而写到一半失败会留下一个**哈希与清单不匹配**的目录 —— 那个状态在启动时
 * 表现为 `sha256_mismatch`，看着像文件损坏，实际是写入中断。
 * `rename` 在同一文件系统内是原子的，所以窗口消失。
 *
 * 临时目录名带随机后缀：并发两个安装同一个 id 时，共用一个临时目录会互相
 * 覆盖对方正在写的文件，最后 rename 出一个两份内容混合的插件。
 */
export async function writeStaged(
  root: string,
  id: string,
  source: string,
  manifestJson: string,
): Promise<{ dir: string }> {
  const safe = assertSafePluginDir(root, id);
  if (!safe.ok) throw new Error(`unsafe plugin dir rejected: ${safe.reason}`);

  await mkdir(root, { recursive: true });
  const staging = join(root, `.staging-${id}-${Math.random().toString(36).slice(2, 10)}`);
  await mkdir(staging, { recursive: true });
  try {
    await writeFile(join(staging, ENTRY_FILENAME), source, 'utf8');
    await writeFile(join(staging, MANIFEST_FILENAME), manifestJson, 'utf8');
    /**
     * 目标已存在时 `rename` 在 Windows 上会 EEXIST/EPERM（POSIX 下则静默替换）。
     * 覆盖安装是明确允许的路径（REQ-08），所以先删再 rename，
     * 并且**只删目标目录**（safe.dir 已校验过在 root 内）。
     */
    await rm(safe.dir, { recursive: true, force: true });
    await rename(staging, safe.dir);
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return { dir: safe.dir };
}

/**
 * 递归删除插件目录。**返回是否真的删掉了东西**。
 *
 * 「目录本来就不存在」不当作失败：卸载是幂等的，重复 DELETE 应得到
 * 同样的结果而不是 404 —— 使用者可能只是刷新后重点了一次。
 */
export async function removePluginDir(root: string, id: string): Promise<boolean> {
  const safe = assertSafePluginDir(root, id);
  if (!safe.ok) throw new Error(`unsafe plugin dir rejected: ${safe.reason}`);
  try {
    await stat(safe.dir);
  } catch {
    return false;
  }
  await rm(safe.dir, { recursive: true, force: true });
  return true;
}
