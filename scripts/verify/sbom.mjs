/**
 * SBOM 生成与一致性校验（NFR-15 / Q-11 / M1 遗留项）。
 *
 * 为什么自己解析 lockfile 而不是装一个 SBOM 工具：
 *   供应链门禁自己又引入一个待审计的依赖，是套娃。pnpm-lock.yaml
 *   v9 的 packages 段结构稳定（键就是 `name@version`），用标准库读即可。
 *
 * 为什么不做 timestamp / serialNumber：
 *   这两字段每次生成都变，CI 里的"SBOM 与 lockfile 一致"就永远失败，
 *   或者只能退化成"文件存在即可"。去掉后 SBOM 是 lockfile 的确定性函数，
 *   check 可以逐字节比较 —— 门禁才真的能拦住"改了依赖忘记更新 SBOM"。
 *
 * 用法：
 *   node scripts/verify/sbom.mjs generate   # 重新生成 sbom.cdx.json
 *   node scripts/verify/sbom.mjs check      # CI 用：文件须与 lockfile 完全一致
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LOCK = resolve(ROOT, 'pnpm-lock.yaml');
const OUT = resolve(ROOT, 'sbom.cdx.json');
const PKG = resolve(ROOT, 'package.json');

const TOOL_VERSION = '1.0.0';

function parseLock(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l === 'packages:');
  if (start < 0) throw new Error('lockfile 中未找到 packages 段（格式变更？）');

  const versions = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    // 顶层段（snapshots: 等）开始，packages 段结束
    if (line && !/^\s/.test(line)) break;
    const m = /^  (?:'([^']+)'|([^\s:]+)):\s*$/.exec(line);
    if (!m) continue;
    const key = m[1] ?? m[2];
    const at = key.lastIndexOf('@');
    if (at <= 0) continue;
    const name = key.slice(0, at);
    const version = key.slice(at + 1);
    // 跳过 link: / file: / 非 semver 条目；它们不是可发布的 npm 组件
    if (!name || !/^\d/.test(version)) continue;
    versions.push({ name, version });
  }

  const latestSpecs = lines.filter((l) => /^\s+specifier:\s*'?latest'?\s*$/.test(l));
  const lockVersion = (/^lockfileVersion:\s*'?([^'\s]+)'?\s*$/m.exec(text)?.[1]) ?? 'unknown';
  return { versions, latestSpecs, lockVersion };
}

/** scoped 包在 purl 里的 namespace 需要转义 @，见 purl spec npm 类型。 */
function toPurl(name, version) {
  const n = name.startsWith('@') ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${n}@${version}`;
}

function buildBom() {
  const pkg = JSON.parse(readFileSync(PKG, 'utf8'));
  const lock = parseLock(readFileSync(LOCK, 'utf8'));

  if (lock.latestSpecs.length > 0) {
    throw new Error(`NFR-15 禁止 latest 标签，发现 ${lock.latestSpecs.length} 处：\n${lock.latestSpecs.join('\n')}`);
  }
  if (lock.versions.length === 0) {
    throw new Error('未从 lockfile 解析出任何依赖，SBOM 不可为空（解析规则可能已失效）');
  }

  const components = lock.versions
    .map(({ name, version }) => ({
      type: 'library',
      'bom-ref': toPurl(name, version),
      name,
      version,
      purl: toPurl(name, version),
    }))
    .sort((a, b) => (a.purl < b.purl ? -1 : a.purl > b.purl ? 1 : 0));

  const unique = new Set(components.map((c) => c.purl));
  if (unique.size !== components.length) {
    throw new Error('SBOM 出现重复 purl，lockfile 解析有歧义');
  }

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      component: {
        type: 'application',
        'bom-ref': toPurl(pkg.name, pkg.version),
        name: pkg.name,
        version: pkg.version,
      },
      tools: [{ vendor: 'AIRouter', name: 'scripts/verify/sbom.mjs', version: TOOL_VERSION }],
      properties: [
        { name: 'airouter:lockfileVersion', value: lock.lockVersion },
        { name: 'airouter:componentCount', value: String(components.length) },
      ],
    },
    components,
  };
}

function serialize(bom) {
  return `${JSON.stringify(bom, null, 2)}\n`;
}

const mode = process.argv[2] ?? 'check';

if (mode === 'generate') {
  const bom = buildBom();
  writeFileSync(OUT, serialize(bom), 'utf8');
  console.log(`[sbom] 已生成 ${OUT}`);
  console.log(`[sbom] CycloneDX 1.5，${bom.components.length} 个组件（含 devDependencies）`);
} else if (mode === 'check') {
  const expected = buildBom();
  if (!existsSync(OUT)) {
    console.error(`[sbom] 缺少 ${OUT}；请先运行 pnpm sbom:generate`);
    process.exit(1);
  }
  const actualText = readFileSync(OUT, 'utf8');
  const expectedText = serialize(expected);
  if (actualText !== expectedText) {
    let actual;
    try {
      actual = JSON.parse(actualText);
    } catch {
      console.error('[sbom] sbom.cdx.json 不是合法 JSON');
      process.exit(1);
    }
    const a = new Set((actual.components ?? []).map((c) => c.purl));
    const b = new Set(expected.components.map((c) => c.purl));
    const added = [...b].filter((x) => !a.has(x));
    const removed = [...a].filter((x) => !b.has(x));
    console.error('[sbom] SBOM 与 lockfile 不一致（依赖变更后未重新生成）');
    console.error(`[sbom] 缺少 ${added.length} 项、多出 ${removed.length} 项`);
    if (added.length) console.error(`[sbom]   缺少示例：${added.slice(0, 5).join(', ')}`);
    if (removed.length) console.error(`[sbom]   多出示例：${removed.slice(0, 5).join(', ')}`);
    console.error('[sbom] 修复：pnpm sbom:generate && git add sbom.cdx.json');
    process.exit(1);
  }
  console.log(`[sbom] 通过：CycloneDX 1.5，${expected.components.length} 个组件与 lockfile 一致`);
} else {
  console.error(`[sbom] 未知模式 ${mode}（可用：generate | check）`);
  process.exit(1);
}
