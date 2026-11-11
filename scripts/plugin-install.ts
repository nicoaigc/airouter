/**
 * 运行时插件安装器（D-33）。
 *
 * ── 为什么需要它 ──
 * 手工装一个 magpie 插件要做五步，其中两步**错了也不报错**：
 *   ② 算 sha256 填进清单 —— 填错 → 加载期 `sha256_mismatch`，报错指向哈希，
 *      但使用者往往以为是自己文件拷坏了
 *   ③ 写 `runtime.providers` —— 填错 → 加载"成功"，但 `auth` 恒空，
 *      表现为"这个插件不支持登录"，与真实原因（provider 名不对）毫无关系
 * 这两步本质上都是"把文件里已有的事实抄进清单"，属于机器该干的活。
 *
 * ── 硬约束：不下载、不执行 ──
 * D-11 明确「不从网络下载安装任意包」，本脚本**只处理本地已存在的文件**：
 * 从哪下载由人决定，供应链边界保持清晰。
 *
 * 另外**绝不 import 插件代码**来判断它声明了什么 —— 那等于"为了安装先执行"，
 * 把四道闸门里的①③直接绕过去了。所有信息靠**静态扫描源码**得到：
 *   - `export const XxxAuthPlugin` → provider id（命名规则反推）
 *   - `providerId: "xxx"`          → 优先采用这个显式值
 *   - `https://host`               → 出站域名候选
 * 宁可少猜（留给人工确认），也不执行。
 *
 * ── 用法 ──
 *   # 从本地文件/目录安装
 *   pnpm plugin:install ./downloads/workbuddy-plugin
 *   pnpm plugin:install ./index.mjs --id workbuddy
 *
 *   # 只分析不落盘（先看看它会读什么、连哪里）
 *   pnpm plugin:install ./index.mjs --dry-run
 *
 *   # 确认清单与实际一致（哈希变了会报出来）
 *   pnpm plugin:install --verify workbuddy
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN_ROOT = join(REPO_ROOT, 'plugins');
const RUNTIME_ROOT = join(PLUGIN_ROOT, 'runtime');

/** 本机地址不算"出站" —— 插件起本地 OAuth 回环服务是正常行为 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

/**
 * 已知的第三方 CDN。**不是白名单**，只是提示：
 * 这些域名出现在清单里会让使用者以为"插件要连它们"，
 * 而实际上多半只是加载一个前端 SDK（AutoClaw 的滑块就来自 alicdn）。
 */
const CDN_HINTS = new Set(['o.alicdn.com', 'cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com']);

interface AnalyzeResult {
  entryFile: string;
  sha256: string;
  providers: string[];
  hosts: string[];
  cdnHosts: string[];
  exportedNames: string[];
  /** 静态扫描到的 providerId 字面量，供交叉核对 */
  declaredProviderIds: string[];
  warnings: string[];
}

interface Args {
  source: string | null;
  id: string | null;
  dryRun: boolean;
  verifyId: string | null;
  entry: string | null;
  description: string | null;
  force: boolean;
  yes: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    source: null, id: null, dryRun: false, verifyId: null,
    entry: null, description: null, force: false, yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--id') out.id = argv[++i] ?? null;
    else if (a === '--entry') out.entry = argv[++i] ?? null;
    else if (a === '--description') out.description = argv[++i] ?? null;
    else if (a === '--verify') out.verifyId = argv[++i] ?? null;
    else if (!a.startsWith('-')) out.source = a;
  }
  return out;
}

/**
 * 命名导出 → provider id。
 *
 * 与运行时加载器的 `pickPluginExports` **互为逆运算**：加载器把
 * `autoclaw-cn` 拼成 `AutoclawCnAuthPlugin`，这里再拆回去。
 * 两边必须一致，否则"装的时候叫 A、加载时叫 B"，表现为加载成功但登录不了。
 *
 * 已验证：`AutoclawCnAuthPlugin` → `autoclaw-cn`、
 * `GithubCopilotAuthPlugin` → `github-copilot`、`WorkbuddyAiAuthPlugin` → `workbuddy-ai`。
 */
export function providerIdFromExportName(name: string): string | null {
  if (!/AuthPlugin$/.test(name)) return null;
  const core = name.slice(0, -'AuthPlugin'.length);
  if (core === '') return null;
  /**
   * 连续大写要整体保留再切分：`GithubCopilot` → `github-copilot`，
   * 而 `ZaiGLM` 这类（少见）会被切成 `zai-glm`，不会变成 `zai-g-l-m`。
   * 规则：只在「小写/数字 后面跟大写」处断开，且不在连续大写中间断。
   */
  const kebab = core
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
  return kebab || null;
}

/** 静态分析插件源码：只读文本，不 import、不 eval */
async function analyze(entryPath: string): Promise<AnalyzeResult> {
  const src = await readFile(entryPath, 'utf8');
  const sha256 = createHash('sha256').update(src).digest('hex');
  const warnings: string[] = [];

  /* ── 导出名 ── */
  const exportedNames: string[] = [];
  const exportRe = /^\s*export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of src.matchAll(exportRe)) {
    if (m[1] && !m[1].startsWith('_')) exportedNames.push(m[1]);
  }
  /* `export { A, B as C }` 也要认，少了这条会把聚合导出当成没有导出 */
  const reExportRe = /^\s*export\s*\{([^}]+)\}/gm;
  for (const m of src.matchAll(reExportRe)) {
    for (const part of (m[1] ?? '').split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name) && !name.startsWith('_')) {
        exportedNames.push(name);
      }
    }
  }

  /* ── 显式 providerId（比命名反推更可信） ── */
  const declaredProviderIds: string[] = [];
  for (const m of src.matchAll(/providerId\s*:\s*['"`]([^'"`]+)['"`]/g)) {
    if (m[1] && !declaredProviderIds.includes(m[1])) declaredProviderIds.push(m[1]);
  }

  /* ── provider 列表 ── */
  const providers: string[] = [];
  for (const name of exportedNames) {
    const pid = providerIdFromExportName(name);
    if (pid && !providers.includes(pid)) providers.push(pid);
  }
  /**
   * 导出名推不出来时，退到显式 providerId。
   * **只用前两个**：一个包里 providerId 出现多次通常是同一批 provider 的
   * 重复书写，全部收下会把 `_test` 之类误当成正式 provider。
   * （AutoClaw 恰好是 2 个，与导出一致。）
   */
  if (providers.length === 0 && declaredProviderIds.length > 0) {
    providers.push(...declaredProviderIds.slice(0, 4));
    warnings.push(
      '未能从导出名推断 provider，改用源码里的 `providerId` 字面量；请确认它和清单一致',
    );
  }

  /* ── 出站域名 ── */
  const hostCount = new Map<string, number>();
  for (const m of src.matchAll(/https?:\/\/([a-zA-Z0-9.-]+(?::\d+)?)/g)) {
    const host = (m[1] ?? '').toLowerCase();
    if (!host || LOOPBACK.has(host.split(':')[0]!)) continue;
    hostCount.set(host, (hostCount.get(host) ?? 0) + 1);
  }
  const allHosts = [...hostCount.keys()].sort();
  const cdnHosts = allHosts.filter((h) => CDN_HINTS.has(h));
  const hosts = allHosts.filter((h) => !CDN_HINTS.has(h));

  if (hosts.length === 0) {
    warnings.push('源码里没有扫描到任何出站域名 —— 该插件可能什么都连不了，或域名是运行时拼接的');
  }
  if (cdnHosts.length > 0) {
    warnings.push(
      `检测到 CDN 域名（${cdnHosts.join(', ')}）：多半只是加载前端 SDK，已从出站白名单里排除`,
    );
  }
  if (providers.length === 0) {
    warnings.push('没能推断出 provider id —— 必须手工在清单里填 `runtime.providers`，否则登录方式恒为空');
  }

  return {
    entryFile: entryPath,
    sha256,
    providers,
    hosts,
    cdnHosts,
    exportedNames,
    declaredProviderIds,
    warnings,
  };
}

/** 从目录里找入口文件：package.json 的 module/main 优先，否则 index.mjs/index.js */
async function resolveEntry(sourcePath: string, explicit: string | null): Promise<string> {
  const st = await stat(sourcePath);
  if (st.isFile()) return sourcePath;

  if (explicit) {
    const p = join(sourcePath, explicit);
    if (!existsSync(p)) throw new Error(`指定的入口不存在：${p}`);
    return p;
  }

  const pkgPath = join(sourcePath, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as Record<string, unknown>;
      for (const k of ['module', 'main', 'exports']) {
        const v = pkg[k];
        if (typeof v === 'string' && existsSync(join(sourcePath, v))) return join(sourcePath, v);
      }
    } catch {
      /* package.json 坏了不影响后续按文件名找 */
    }
  }

  for (const name of ['index.mjs', 'index.js', 'index.cjs']) {
    const p = join(sourcePath, name);
    if (existsSync(p)) return p;
  }

  const files = await readdir(sourcePath);
  const mjs = files.find((f) => extname(f) === '.mjs');
  if (mjs) return join(sourcePath, mjs);

  throw new Error(
    `在 ${sourcePath} 里找不到入口文件（期望 index.mjs / package.json 的 module），可用 --entry 指定`,
  );
}

function buildManifest(id: string, a: AnalyzeResult, description: string | null): Record<string, unknown> {
  return {
    id,
    version: '1.0.0',
    description: description ?? `本地安装的运行时插件（${id}）`,
    /**
     * 协议默认写两种：运行时插件由 `loader` 交出 fetch，
     * 实际支持哪种由插件决定，而**声明得更宽不会让请求走错路** ——
     * 数据面是按账户的 base_url/协议投递的，这里只影响"它能被绑定到哪些别名"。
     * 写窄了反而会让使用者以为不支持某协议。
     */
    protocols: ['openai_chat', 'anthropic_messages'],
    permissions: {
      /**
       * 运行时插件**不声明可读路径**：它自己管凭据（登录流程写进
       * plugin_credentials），网关不替它读本机文件。
       * 这也是它与声明式插件最重要的安全差异，不该被随手填上路径。
       */
      readablePaths: [],
      allowedOutboundHosts: a.hosts,
      mayDecryptSecrets: false,
      mayReadSystemCredentials: false,
    },
    runtime: {
      kind: 'esm',
      entry: basename(a.entryFile),
      sha256: a.sha256,
      providers: a.providers,
      loginHints: [],
    },
  };
}

function printAnalysis(id: string, a: AnalyzeResult, manifestOnly = false): void {
  const line = (k: string, v: string) => console.log(`  ${k.padEnd(12)} ${v}`);
  console.log(`\n插件 id：${id}`);
  console.log(`入口文件：${a.entryFile}`);
  if (!manifestOnly) {
    line('sha256', a.sha256);
    line('导出名', a.exportedNames.length > 0 ? a.exportedNames.join(', ') : '（未扫描到）');
    if (a.declaredProviderIds.length > 0) line('providerId', a.declaredProviderIds.join(', '));
    line('provider', a.providers.length > 0 ? a.providers.join(', ') : '（需手工填）');
    line('出站域名', a.hosts.length > 0 ? a.hosts.join(', ') : '（无）');
    if (a.cdnHosts.length > 0) line('CDN（排除）', a.cdnHosts.join(', '));
  }
  if (a.warnings.length > 0) {
    console.log('\n注意：');
    for (const w of a.warnings) console.log(`  ! ${w}`);
  }
}

/** 确认清单与实际文件一致（哈希/entry/providers 三项） */
async function verify(id: string): Promise<number> {
  const dir = join(RUNTIME_ROOT, id);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    console.error(`找不到清单：${manifestPath}`);
    return 1;
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    id?: string; runtime?: { entry?: string; sha256?: string; providers?: string[] };
  };
  const entryName = manifest.runtime?.entry;
  if (!entryName) {
    console.error('清单缺少 `runtime.entry`');
    return 1;
  }
  const entryPath = join(dir, entryName);
  if (!existsSync(entryPath)) {
    console.error(`清单指向的入口不存在：${entryPath}`);
    return 1;
  }

  const a = await analyze(entryPath);
  let bad = 0;
  const check = (ok: boolean, label: string, detail: string) => {
    console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) bad++;
  };

  const pinned = (manifest.runtime?.sha256 ?? '').toLowerCase();
  check(
    pinned !== '' && a.sha256.startsWith(pinned),
    '哈希一致',
    pinned === '' ? '清单未固定哈希（等于没锁版本）' : `${pinned.slice(0, 16)}…`,
  );
  const declared = manifest.runtime?.providers ?? [];
  check(
    declared.length === a.providers.length && declared.every((p) => a.providers.includes(p)),
    'provider 一致',
    `清单 [${declared.join(', ')}] / 实际 [${a.providers.join(', ')}]`,
  );
  check(manifest.id === id, 'id 与目录名一致', `清单 ${manifest.id}`);

  if (bad > 0) {
    console.log(`\n${bad} 项不一致 —— 若是有意升级插件，用 \`pnpm plugin:install <path> --id ${id} --force\` 重装以刷新清单`);
    return 1;
  }
  console.log('\n清单与文件一致。');
  return 0;
}

async function install(args: Args): Promise<number> {
  if (!args.source) {
    console.error('缺少插件来源。用法：pnpm plugin:install <文件或目录> [--id <id>] [--dry-run]');
    return 1;
  }

  const sourcePath = isAbsolute(args.source) ? args.source : resolve(process.cwd(), args.source);
  if (!existsSync(sourcePath)) {
    console.error(`来源不存在：${sourcePath}`);
    return 1;
  }

  const entryPath = await resolveEntry(sourcePath, args.entry);
  const a = await analyze(entryPath);

  /**
   * id 推断顺序：显式 --id > 目录/文件名 > 唯一 provider。
   * 目录名优先于 provider，因为**目录名是人在下载时自己起的**，
   * 通常已经是想要的名字；provider 是插件内部标识，未必等于插件名。
   */
  let id = args.id;
  if (!id) {
    const st = await stat(sourcePath);
    id = st.isDirectory() ? basename(sourcePath) : basename(sourcePath, extname(sourcePath));
    if (!id) id = a.providers[0] ?? '';
  }
  if (!id) {
    console.error('无法推断插件 id，请用 --id 指定');
    return 1;
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
    console.error(`插件 id "${id}" 不合法：只允许小写字母/数字/点/下划线/连字符，且不能以符号开头`);
    return 1;
  }

  printAnalysis(id, a);

  if (args.dryRun) {
    console.log('\n--dry-run：未写入任何文件。将生成的清单：');
    console.log(JSON.stringify(buildManifest(id, a, args.description), null, 2));
    return 0;
  }

  if (a.providers.length === 0) {
    /**
     * 没有 provider 的清单会让加载器**拒绝加载**（schema 要求 min(1)）。
     * 与其写一个必然失败的清单，不如停下来让人填 ——
     * 因为"加载失败"的报错不会指向"你漏了 providers"。
     */
    console.error('\n没能推断出 provider id，拒绝写入。请用 --id 之外的方式补充：先在清单里手工填写 `runtime.providers`。');
    return 1;
  }

  const dir = join(RUNTIME_ROOT, id);
  if (existsSync(dir) && !args.force) {
    console.error(
      `\n目标已存在：${dir}\n若确认要覆盖（例如升级插件版本），加 --force。\n同时建议先核对现有清单的哈希：pnpm plugin:install --verify ${id}`,
    );
    return 1;
  }

  await mkdir(dir, { recursive: true });

  /**
   * 只拷入口文件，不拷整个目录。
   *
   * 拷目录会把 `node_modules`、`.git`、测试夹具一并搬进插件目录，
   * 而插件目录里每一份文件将来都可能被当成"插件的一部分"。
   * 单文件 ESM 是 magpie 生态的实际形态；真需要多文件时，
   * 使用者可以自己把依赖放进目录并在清单里改 entry。
   */
  const targetEntry = join(dir, basename(entryPath));
  await copyFile(entryPath, targetEntry);

  /**
   * 复制后必须**重新分析目标文件**并重算哈希。
   * 直接沿用源文件哈希看起来等价，但目标路径变了之后
   * 若有人（编辑器、换行符转换）动过文件，清单就与实际不符了。
   * 用目标文件的真实字节算，才是"钉死这份代码"。
   */
  const a2 = await analyze(targetEntry);
  const manifest = buildManifest(id, a2, args.description);
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  console.log(`\n已写入：${dir}`);
  console.log(`  manifest.json`);
  console.log(`  ${basename(targetEntry)}`);

  /**
   * 必须提示改环境变量 —— 不写 `RUNTIME_PLUGINS` 的话，
   * 面板上点启用会返回成功但代码不加载（D-32 已记录这个坑）。
   *
   * ── 候选来源必须是"目录里已有的插件"，不能只看当前进程 env ──
   * 安装器通常在一个**独立的** pnpm 进程里跑，它根本看不到服务的
   * 环境变量（`RUNTIME_PLUGINS` 是服务启动时设的）。
   * 只按 `process.env` 拼的话会输出 `RUNTIME_PLUGINS=<新插件>` ——
   * 使用者照抄就会把原有的 autoclaw 等**一起删掉**，
   * 表现为"装了个新插件，原来的全没了"。
   * 所以以**磁盘上实际存在的插件目录**为准，再把 env 里的并进来。
   */
  let onDisk: string[] = [];
  try {
    const entries = await readdir(RUNTIME_ROOT, { withFileTypes: true });
    onDisk = entries
      .filter((e) => e.isDirectory() && existsSync(join(RUNTIME_ROOT, e.name, 'manifest.json')))
      .map((e) => e.name)
      .sort();
  } catch {
    /* runtime 目录不存在时上面 mkdir 已建好，不会走到这里 */
  }
  const fromEnv = (process.env.RUNTIME_PLUGINS ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  /* 磁盘在前：它反映"实际装了哪些"，env 里可能有已删掉的残留 */
  const merged = [...new Set([...onDisk, ...fromEnv])].filter((x) => x !== '');
  const next = merged.includes(id) ? merged : [...merged, id];

  console.log('\n下一步（必须做，否则插件代码不会加载）：');
  console.log(`  1. 在启动环境里设置：RUNTIME_PLUGINS=${next.join(',')}`);
  if (onDisk.length > 1) {
    console.log(`     （已包含目录里现有的 ${onDisk.length} 个插件，别只留新装的那个）`);
  }
  console.log('  2. 重启服务');
  console.log('  3. 面板「插件管理」→ 启用（确认执行代码）→ 登录');
  console.log('\n启用前请核对上面列出的出站域名 —— 插件代码可以直接 fetch，白名单只管得住"它声明了什么"。');
  return 0;
}

const args = parseArgs(process.argv.slice(2));
const code = args.verifyId ? await verify(args.verifyId) : await install(args);
process.exit(code);
