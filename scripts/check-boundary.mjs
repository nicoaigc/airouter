import { readFileSync, existsSync, readdirSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const failures = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };

const config = read('packages/app/src/config.ts');
const server = read('packages/app/src/server.ts');
const vite = read('apps/web/vite.config.ts');

check(/const HOST = '127\.0\.0\.1'/.test(config), 'config.ts: HOST 必须是常量 127.0.0.1');
check(/host: config\.host/.test(server), 'server.ts: listen() 必须消费 config.host');
check(!/0\.0\.0\.0|'::'/.test(server), 'server.ts: 出现非本机绑定字面量');
check(/host: '127\.0\.0\.1'/.test(vite), 'vite.config.ts: 开发服务器必须仅绑本机');
check(read('.gitignore').includes('.env'), '.gitignore: 未忽略 .env');
check(existsSync(new URL('../pnpm-lock.yaml', import.meta.url)), 'lockfile 缺失（NFR-15）');
check(existsSync(new URL('../.nvmrc', import.meta.url)), '.nvmrc 缺失');
check(read('.nvmrc').trim().startsWith('22'), '.nvmrc 未固定 Node 22');
check(!/sk-[A-Za-z0-9]{8,}/.test(read('.env.example')), '.env.example 含疑似密钥字面量');
check(/PORT=39000/.test(read('.env.example')), '默认端口口径漂移（应为 39000）');
// 插件安全基线：默认全停 + 缺 permissions 拒绝加载（CI 静态断言）
const registry = read('packages/plugins/src/registry.ts');
check(/enabled: false/.test(registry), 'plugins: 默认全停缺失');
check(registry.includes('plugin_manifest_invalid'), 'plugins: 清单校验失败未拒绝加载');
const manifest = read('packages/contracts/src/plugin-manifest.ts');
check(/permissions: pluginPermissionSchema/.test(manifest), 'contracts: permissions 不再是必填');
check(!/permissions:.*\.optional\(\)/.test(manifest), 'contracts: permissions 被改成可选');

/**
 * D-17（2026-11-06）：不做静态加密 → 明文列存在，因此下面三条变成硬约束。
 *
 * 不加密可以接受（单人自用），但「明文列不能被随手塞进响应/日志」不行：
 * 那会把一个"能接受的风险"变成"必然发生的泄漏"。
 * 这三条断言就是替代掉加密的那部分防护。
 */
const routingRepo = read('packages/storage/src/routing-repo.ts');
// 1) 选路候选结构里不能带明文（只在投递前那一刻单独取）
const candidateBlock = routingRepo.slice(
  routingRepo.indexOf('export interface RoutingCandidate'),
  routingRepo.indexOf('export async function resolveCandidates')
);
check(
  !/secretPlain\s*:/.test(candidateBlock),
  'routing-repo: RoutingCandidate 不得携带 secretPlain（候选列表扩散明文面）'
);
// 2) 明文只能通过 pickActiveKey 单点取出
check(
  /pickActiveKey[\s\S]{0,400}secretPlain/.test(routingRepo),
  'routing-repo: 明文应只经 pickActiveKey 取出（便于审计调用点）'
);
// 3) 全仓扫描：除 storage/测试/脱敏模块外，不得出现 secret_plain 字段透传
const leakSources = [];
const scannedFiles = [];
for (const dir of ['packages/api/src', 'packages/admin/src', 'packages/app/src', 'packages/protocols/src', 'packages/upstream/src']) {
  let entries;
  try {
    entries = readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true });
  } catch (err) {
    // 只容忍「目录不存在」；其它错误必须炸出来，否则扫描会静默跳过
    if (err.code === 'ENOENT') continue;
    throw err;
  }
  for (const e of entries) {
    if (!e.isDirectory() && e.name.endsWith('.ts')) {
      const rel = `${dir}/${e.name}`;
      scannedFiles.push(rel);
      if (/secret_plain|secretPlain/.test(read(rel))) leakSources.push(rel);
    }
  }
}
// 扫描必须真的看过东西，否则「0 处泄漏」毫无意义（曾因缺 import 被 try/catch 吞掉而假通过）
check(scannedFiles.length >= 5, `明文透传扫描未覆盖到文件（仅 ${scannedFiles.length} 个）`);
check(
  leakSources.length === 0,
  `以下文件直接触碰明文列，应改为经 storage 的接口取用：${leakSources.join(', ')}`
);

// 4) 脱敏工具必须存在且被导出（替代加密的那道防线）
const coreIndex = read('packages/core/src/index.ts');
check(/export \* from '\.\/secret'/.test(coreIndex), 'core: 脱敏模块未导出');
const secretSrc = read('packages/core/src/secret.ts');
for (const fn of ['maskSecret', 'fingerprintSecret', 'redactText', 'redactDeep', 'containsPlaintextSecret']) {
  check(secretSrc.includes(`export function ${fn}`), `core/secret: 缺少 ${fn}()`);
}

if (failures.length) {
  console.error('[check:boundary] FAILED');
  for (const f of failures) console.error('  -', f);
  process.exit(1);
}
console.log('[check:boundary] OK: 本机绑定 / 密钥忽略 / lockfile / 插件默认全停与清单必填');
