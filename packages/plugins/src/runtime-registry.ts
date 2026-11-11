/**
 * 运行时插件注册表（D-31）。
 *
 * ── 为什么需要它 ──
 * `loadPluginsFromDir` 扫的是 `plugins/<id>/manifest.json`（声明式）。
 * 运行时插件放在 `plugins/runtime/<id>/`，两者目录层级不同 ——
 * 不是为了绕开扫描，而是**刻意分开**：
 * 一个可执行插件与一个只读清单混在同一层，使用者打开目录时
 * 看不出哪份会跑代码，而它们的风险等级完全不同。
 *
 * ── 加载时机 ──
 * 与声明式插件一样在 `buildApp` 里加载，但**只加载已启用且哈希已确认的**：
 * 未确认的插件不 `import()`，连代码都不进内存。
 * 「装了」与「启用」在这里是两件事：
 *   装了 = 目录存在、清单合法
 *   启用 = 过了四道闸门、代码已加载
 *
 * ── 失败不阻断启动 ──
 * 一个插件加载失败（哈希不符、导入报错）不该让网关起不来。
 * 但必须**把原因留在 summaries 里**，否则使用者看到"插件列表里有它、
 * 但就是登录不了"，无从判断是哈希不对还是代码报错。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginManifest } from '@airouter/contracts';
import { validateManifest } from './registry';
import {
  loadRuntimePlugin,
  RUNTIME_PLUGIN_DIRNAME,
  type LoadedRuntimePlugin,
} from './runtime';

/** 一个运行时插件的注册结果 */
export interface RuntimePluginEntry {
  id: string;
  manifest: PluginManifest;
  /** 加载成功才有；失败时为 null 并附 `error` */
  plugin: LoadedRuntimePlugin | null;
  /** 加载失败原因（未确认 / 哈希不符 / 导入失败…） */
  error: string | null;
  /** 清单里声明的 provider（加载失败也能知道它会提供什么） */
  providers: string[];
  /**
   * 加载结果的**结构化**表达。
   *
   * ── 为什么不能靠 `error` 字符串判断"是没启用还是加载炸了" ──
   * 两种都带 `error`（未启用也要给原因，见下方注释），于是管理面只能靠
   * 匹配 'not enabled' 前缀去区分 —— 那是把一个语义判断绑在文案上，
   * 改一个字就会静默把「已启用 · 待重启」显示成「加载失败」。
   * 而这两个状态给使用者的下一步动作完全相反：一个去重启，一个去修代码。
   */
  loadOutcome: 'loaded' | 'skipped_not_enabled' | 'failed';
  /**
   * 卸载时刻（内存态，不落库）。
   *
   * ── 为什么卸载后仍然留着 entry，只是打个标记 ──
   * REQ-14 要求卸载后列表里**不能消失** —— 消失了使用者会以为已经彻底清掉，
   * 而实际上代码还在进程里跑着（Node 无法 unloading 已 `import()` 的 ESM，
   * 闭包里握着的 token 也一起驻留）。所以这里如实保留 entry：
   * `present` 判 false（磁盘没了）、`codeResident` 判 true（代码还在），
   * 列表于是能显示「已停止 · 代码驻留」这个一等状态，而不是靠注释说明。
   *
   * 反过来说：想"卸载即腾内存"就只能放弃"列表可见"，二者不可兼得。
   */
  uninstalledAt?: Date | null;
}

export interface RuntimeLoadReport {
  loaded: string[];
  /** 已注册但未成功加载的（含未确认） */
  notLoaded: Array<{ id: string; reason: string }>;
  rejected: Array<{ file: string; reason: string }>;
}

export class RuntimePluginRegistry {
  private entries = new Map<string, RuntimePluginEntry>();

  set(entry: RuntimePluginEntry): void {
    this.entries.set(entry.id, entry);
  }

  get(id: string): RuntimePluginEntry | null {
    return this.entries.get(id) ?? null;
  }

  /** 已成功加载（代码在内存里、可登录可投递）的插件 */
  loadedPlugin(id: string): LoadedRuntimePlugin | null {
    return this.entries.get(id)?.plugin ?? null;
  }

  /**
   * 按 provider 反查已加载的插件。
   *
   * 数据面需要它：候选只知道自己属于哪个账户，而账户的 providerType 是
   * `plugin:<id>` —— id 有了，但要投递得知道插件实例与它的 provider 名。
   */
  findByProvider(provider: string): { entry: RuntimePluginEntry; plugin: LoadedRuntimePlugin } | null {
    for (const e of this.entries.values()) {
      if (!e.plugin) continue;
      if (!e.providers.includes(provider)) continue;
      return { entry: e, plugin: e.plugin };
    }
    return null;
  }

  all(): RuntimePluginEntry[] {
    return [...this.entries.values()];
  }

  /**
   * 卸载后打标记，**不删 entry、不摘 `plugin` 实例**。
   *
   * 摘掉的后果：`findByProvider` 立刻返回 null，正在进行中的投递虽然不受影响
   * （已拿到 fetch），但"列表里看不见它"会让使用者以为彻底清掉了 ——
   * 而进程里那段代码仍然持有 token、仍然能被闭包调用。保留 entry 才能如实
   * 说出"文件没了、代码还在"。
   *
   * 不存在的 id 不抛错：卸载是幂等的，重复 DELETE 应得到同样的结果，
   * 而不是 404（使用者可能只是刷新后重点了一次）。
   */
  markUninstalled(id: string): void {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.set(id, { ...e, uninstalledAt: new Date() });
  }

  /**
   * 磁盘上仍然存在的插件 id 集合。
   *
   * 为什么不直接用 `all().map(e => e.id)`：卸载后 entry 还在（见上），
   * 而"列表里显示"与"磁盘上有"是两个维度 —— 混成一个会让
   * `GET /plugins` 把已卸载的插件报成 `present: true`。
   */
  presentIds(): Set<string> {
    const out = new Set<string>();
    for (const e of this.entries.values()) {
      if (!e.uninstalledAt) out.add(e.id);
    }
    return out;
  }

  /** 代码驻留（卸载后 entry 仍持有 plugin 实例）的插件 id 集合 */
  residentIds(): Set<string> {
    const out = new Set<string>();
    for (const e of this.entries.values()) {
      if (e.uninstalledAt && e.plugin !== null) out.add(e.id);
    }
    return out;
  }

  countLoaded(): number {
    return [...this.entries.values()].filter((e) => e.plugin !== null).length;
  }
}

export function createRuntimePluginRegistry(): RuntimePluginRegistry {
  return new RuntimePluginRegistry();
}

/**
 * 从 `<pluginDir>/runtime/` 下加载运行时插件。
 *
 * `enabledIds` 由调用方给出（来自持久层/内存态的启用状态）：
 * **未启用的插件不会被 import**，这样"装着但没开"的插件不占内存、
 * 也不产生任何执行机会。
 */
export async function loadRuntimePluginsFromDir(
  registry: RuntimePluginRegistry,
  pluginDir: string,
  enabledIds: Set<string>,
  host: { auth: { set: (provider: string, auth: Record<string, unknown>) => Promise<void> } },
): Promise<RuntimeLoadReport> {
  const loaded: string[] = [];
  const notLoaded: Array<{ id: string; reason: string }> = [];
  const rejected: Array<{ file: string; reason: string }> = [];

  const dir = join(pluginDir, RUNTIME_PLUGIN_DIRNAME);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    /* 没有 runtime 目录是常态（一个运行时插件都没装） */
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { loaded, notLoaded, rejected };
    }
    rejected.push({ file: dir, reason: `cannot read runtime dir: ${(err as NodeJS.ErrnoException).code}` });
    return { loaded, notLoaded, rejected };
  }

  for (const name of entries.sort()) {
    const manifestPath = join(dir, name, 'manifest.json');
    let raw: string;
    try {
      raw = await readFile(manifestPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        rejected.push({ file: manifestPath, reason: `read failed: ${(err as NodeJS.ErrnoException).code}` });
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

    const check = validateManifest(parsed);
    if (!check.ok) {
      rejected.push({ file: manifestPath, reason: check.reason });
      continue;
    }
    const manifest = check.manifest;

    /**
     * 放在 runtime 目录下却没声明 `runtime` 块 —— 几乎一定是放错了位置。
     * 报出来而不是静默跳过：否则使用者会以为"插件装好了"，
     * 而实际上它既不在声明式列表里（目录不同）也不在运行时列表里。
     */
    if (!manifest.runtime) {
      rejected.push({
        file: manifestPath,
        reason: 'manifest declares no `runtime` block (did you mean to put it in the declarative dir?)',
      });
      continue;
    }

    const enabled = enabledIds.has(manifest.id);
    if (!enabled) {
      registry.set({
        id: manifest.id,
        manifest,
        plugin: null,
        /**
         * 未启用也记 `error`，不记 null。
         *
         * 从管理面看，"没加载"与"加载失败"给使用者的下一步动作是**一样**的
         * （去启用/去修），而 `error:null` 会让接口回 `loadError:null` ——
         * 前端只能显示"加载失败：无"，那是最没用的一种错误信息。
         */
        error: 'not enabled (enable it in the plugin list first)',
        providers: [...manifest.runtime.providers],
        loadOutcome: 'skipped_not_enabled',
      });
      notLoaded.push({ id: manifest.id, reason: 'not enabled' });
      continue;
    }

    const result = await loadRuntimePlugin({
      dir: join(dir, name),
      manifest,
      host,
      acknowledgedCode: true,
    });

    if (!result.ok) {
      registry.set({
        id: manifest.id,
        manifest,
        plugin: null,
        error: `${result.reason}${result.detail ? `: ${result.detail}` : ''}`,
        providers: [...manifest.runtime.providers],
        loadOutcome: 'failed',
      });
      notLoaded.push({ id: manifest.id, reason: result.reason });
      continue;
    }

    registry.set({
      id: manifest.id,
      manifest,
      plugin: result.plugin,
      error: null,
      providers: [...manifest.runtime.providers],
      loadOutcome: 'loaded',
    });
    loaded.push(manifest.id);
  }

  return { loaded, notLoaded, rejected };
}
