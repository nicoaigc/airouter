import { readdirSync, readFileSync, existsSync } from 'node:fs';

const base = new URL('../packages/', import.meta.url);
const depsOf = {};
const srcOf = {};
for (const name of readdirSync(base)) {
  const p = new URL(`${name}/package.json`, base);
  if (!existsSync(p)) continue;
  const j = JSON.parse(readFileSync(p, 'utf8'));
  depsOf[name] = Object.keys(j.dependencies ?? {}).filter((d) => d.startsWith('@airouter/'));
  // 收集 src 下的导入，用于识别「声明了依赖却从未使用」的凑门禁写法（RV-21）
  const dir = new URL(`${name}/src/`, base);
  let text = '';
  if (existsSync(dir)) {
    const walk = (u) => {
      for (const e of readdirSync(u)) {
        const child = new URL(e, u);
        if (existsSync(new URL(`${e}/`, u)) && !e.includes('.')) walk(new URL(`${e}/`, u));
        else if (e.endsWith('.ts')) text += readFileSync(child, 'utf8');
      }
    };
    walk(dir);
  }
  srcOf[name] = text;
}
const has = (from, to) => (depsOf[from] ?? []).includes(`@airouter/${to}`);
const uses = (from, to) => (srcOf[from] ?? '').includes(`@airouter/${to}`);
const failures = [];
const warns = [];
const check = (cond, msg) => { if (!cond) failures.push(msg); };

check((depsOf.contracts ?? []).length === 0, 'contracts 不得依赖任何 workspace 包');
check((depsOf.core ?? []).length === 0, 'core 不得依赖任何 workspace 包');
check(!has('core', 'api') && !has('core', 'storage') && !has('core', 'catalog'), 'core 反向依赖了上层包');
check(!has('storage', 'api') && !has('storage', 'admin') && !has('storage', 'app'), 'storage 反向依赖了 api/admin/app');
check(!has('plugins', 'api') && !has('plugins', 'storage'), 'plugins 依赖了 api/storage');
check(!has('core', 'catalog') && !has('protocols', 'catalog'), 'catalog 被 core/protocols 反向依赖（目录须只读于选路之外）');
check(!has('contracts', 'api'), 'contracts 反向依赖 api');
check(!has('upstream', 'api') && !has('upstream', 'catalog'), 'upstream 反向依赖 api/catalog');
check(has('api', 'contracts'), 'api 未依赖 contracts（统一错误体与契约应唯一）');

/**
 * M1 管理面装配方向：admin 是业务层，api 是路由层。
 *
 *   api  → admin → storage → (schema)
 *
 * 三条都要断言，缺一条这条链就能被悄悄写反：
 *  - admin 不依赖 api：否则 HTTP 细节（req/reply）会渗进业务层，
 *    业务测试也就不得不构造请求对象；这时。
 *  - admin 必须依赖 storage：真正取数与写库都在那里。
 *  - api 必须依赖 admin：路由层只是转发，不能自己拼 SQL。
 *    （这条在下面 has('api','admin') 里，加在这里是为了让这组规则读起来完整）
 */
check(!has('admin', 'api'), 'admin 反向依赖了 api（业务层不得引用路由层）');
check(has('admin', 'storage'), 'admin 未依赖 storage（业务层必须经 storage 取数）');
check(has('api', 'admin'), 'api 未依赖 admin（路由层应转发给业务层，而非自己实现）');

// NFR-18 的实质要求是「目录刷新复用已校验的出站策略」，因此必须真的有引用，
// 不能只写进 package.json 骗过方向检查。
check(has('catalog', 'upstream') && uses('catalog', 'upstream'), 'catalog 未真正复用 upstream 的已校验出站策略');

// 反向检查：声明了却从未 import 的 workspace 依赖，属虚挂依赖
for (const [from, deps] of Object.entries(depsOf)) {
  for (const d of deps) {
    const to = d.replace('@airouter/', '');
    if (to !== from && !uses(from, to)) warns.push(`${from} 声明了 ${d} 但 src 中未使用`);
  }
}

/**
 * devDependencies 也要看方向。
 *
 * 漏掉的后果很具体：测试里可以 `import { buildApp } from '@airouter/api'`，
 * 只要写进 devDependencies，所有方向规则就都绕过去了 —— 生产代码边界干净，
 * 但测试已经把上下层焊在一起，重构时照样炸。
 * 规则与 dependencies 同源，只是允许它「只在 test/ 出现」。
 */
const devDepsOf = {};
for (const name of readdirSync(base)) {
  const p = new URL(`${name}/package.json`, base);
  if (!existsSync(p)) continue;
  const j = JSON.parse(readFileSync(p, 'utf8'));
  devDepsOf[name] = Object.keys(j.devDependencies ?? {}).filter((d) => d.startsWith('@airouter/'));
}

// 把 test 目录的导入也算进 uses()，否则「只在测试里用」会被误判成虚挂
const testSrcOf = {};
for (const name of readdirSync(base)) {
  const dir = new URL(`${name}/test/`, base);
  let text = '';
  if (existsSync(dir)) {
    for (const e of readdirSync(dir)) {
      if (e.endsWith('.ts')) text += readFileSync(new URL(e, dir), 'utf8');
    }
  }
  testSrcOf[name] = text;
}
const usesAnywhere = (from, to) =>
  uses(from, to) || (testSrcOf[from] ?? '').includes(`@airouter/${to}`);

const devBanned = [
  ['contracts', ['api', 'storage', 'app']],
  ['core', ['api', 'storage', 'app', 'admin']],
  ['storage', ['api', 'admin', 'app']],
  ['plugins', ['api', 'storage', 'app']],
  ['protocols', ['api', 'app']],
  ['upstream', ['api', 'app']],
  ['catalog', ['api', 'app']],
];
for (const [from, banned] of devBanned) {
  for (const to of banned) {
    check(!(devDepsOf[from] ?? []).includes(`@airouter/${to}`),
      `${from} 的 devDependency 反向依赖了 ${to}（测试也不许焊上下层）`);
  }
}

for (const [from, deps] of Object.entries(devDepsOf)) {
  for (const d of deps) {
    const to = d.replace('@airouter/', '');
    if (to !== from && !usesAnywhere(from, to)) warns.push(`${from} 声明了 devDep ${d} 但 src/ 与 test/ 均未使用`);
  }
}

if (failures.length) {
  console.error('[check:packages] FAILED');
  for (const f of failures) console.error('  -', f);
  if (warns.length) for (const w of warns) console.error('  ! ', w);
  process.exit(1);
}
for (const w of warns) console.warn('[check:packages] warn:', w);
console.log('[check:packages] OK:', Object.keys(depsOf).length, '个包的依赖方向合规');
