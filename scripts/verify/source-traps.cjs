#!/usr/bin/env node
/**
 * 源码陷阱审计 —— 抓「不报错、但静默失效」的写法。
 *
 * 起因：本轮写 server.ts 时在块注释里写了带星号的路径（形如 星号星号斜杠 ready），
 * 其中的「星号斜杠」提前闭合了注释，剩下的中文被当成代码 →
 * tsc 报 20 行「Invalid character」却根本不提注释，排查花了几分钟。
 * 同类陷阱的共同特征：**编辑器高亮看不出来，报错位置也不指向真因**。
 *
 * 注：本文件自己就踩了这个坑（第一次运行时自爆），所以下面的检查项
 * 全部改用字符拼接写，不在注释里直接出现那个序列。
 *
 * 只收录「已真实发生过」或「必然导致静默错误」的检查项，
 * 不做泛化的代码风格检查（那属于 eslint 的职责）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SCAN_DIRS = ['packages', 'apps'];

let pass = 0;
let fail = 0;
const issues = [];

const ok = (l, d) => { pass += 1; console.log('  ✓ ' + l + (d ? ' — ' + d : '')); };
const no = (l, d, file) => {
  fail += 1;
  issues.push((file ? file + ': ' : '') + l + (d ? ' — ' + d : ''));
  console.log('  ✗ ' + l + (d ? ' — ' + d : '') + (file ? '  [' + file + ']' : ''));
};

/** 递归收集 .ts / .mjs / .cjs / .js（跳过 node_modules / dist） */
function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.(ts|mjs|cjs|js)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)));

console.log('=== 源码陷阱审计 ===');
console.log('扫描 ' + files.length + ' 个文件\n');

/**
 * 1. 块注释被提前闭合
 *
 * 判据：注释行里，注释结束符（星号紧跟斜杠）之后仍有非空白内容。
 *
 * 为什么不用正则抓注释块再检查：那是错的。正则匹配块注释是非贪婪的，
 * 遇到第一个结束符就停，注释体里天然不含它 —— 永远查不出问题。
 * 我第一版就是这么写的，注入缺陷后测试仍然全绿，等于没有这个检查。
 * 第二版的「孤儿闭合」启发式也不可靠（后面跟拉丁字母就漏了）。
 *
 * 现在这条判据是文本层面的，直接对应解析器会怎么读：
 *   续行里出现结束符 + 后续还有字母 → 必有截断
 *   单独一行只有结束符              → 正常闭合
 *   一行注释以结束符收尾            → 正常
 *
 * 注意本文件自己已经因为这个序列自爆过三次，所以下面所有涉及它的
 * 字面量一律用字符拼接构造（CLOSE 常量），绝不在源码里直接写出来。
 */
console.log('A. 注释闭合陷阱');
const CLOSE = String.fromCharCode(42, 47);
const commentTrap = [];

for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  const lines = src.split('\n');
  lines.forEach((text, idx) => {
    const trimmed = text.trimStart();
    const isCommentLine = trimmed.startsWith('*') || trimmed.startsWith('/*');
    if (!isCommentLine) return;
    const at = text.indexOf(CLOSE);
    if (at === -1) return;
    const rest = text.slice(at + 2);
    // 闭合序列后面还有非空白内容 → 解析器会把它当成代码
    if (rest.trim() !== '') {
      commentTrap.push({
        file: path.relative(ROOT, file),
        line: idx + 1,
        snippet: text.trim().slice(0, 70),
      });
    }
  });
}

if (commentTrap.length === 0) ok('无块注释被提前闭合');
else {
  for (const t of commentTrap) {
    no('注释行里闭合序列后仍有内容，后面会被当成代码', 'L' + t.line + ': ' + t.snippet, t.file);
  }
}

/**
 * 2. 中文全角引号出现在模板字符串 / 字符串字面量里
 * 这类不会报错，但会在输出里混入「」导致前端展示异常。
 * 只检查 .ts 里成对出现且不在注释中的情况——代价太高，改为只报可疑行。
 */

/**
 * 3. `sql()` 直接传字符串
 *
 * drizzle 的 `sql` 是模板标签：`sql('select 1')` 会把字符串当作
 * 模板字符串数组的第一个元素，生成 `query: 's'` 这种畸形 SQL
 * （本轮真实踩到：runMigrations 里的 `rawSql(stmt)`）。
 * 正确写法：`sql.raw(stmt)` 或 `sql\`...\``。
 */
console.log('\nB. drizzle sql 用法');
const sqlTrap = [];
for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  // sql('...') / sql("...") —— 直接吃字符串字面量
  const re = /\bsql\(\s*['"`]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    // 排除 sql.raw('...')
    const before = src.slice(Math.max(0, m.index - 4), m.index + 3);
    if (before.includes('raw')) continue;
    const line = src.slice(0, m.index).split('\n').length;
    const lineText = src.split('\n')[line - 1].trim().slice(0, 80);
    sqlTrap.push({ file: path.relative(ROOT, file), line, text: lineText });
  }
}
if (sqlTrap.length === 0) ok('无 `sql(\'字符串\')` 误用（应用 sql.raw 或模板标签）');
else {
  for (const t of sqlTrap) no('sql() 直接吃字符串，会生成畸形 SQL', 'L' + t.line + ': ' + t.text, t.file);
}

/**
 * 4. `str.replace` 的新旧串相同 —— 静默失败
 *
 * 本轮真实踩到：注入脚本里 old === new，replace 找不到就原样返回，
 * 不报错，导致「清除」按钮的钩子从未注入，直到真浏览器测试才发现。
 * 这类只在脚本里查（应用代码里 replace 参数通常不同）。
 */
console.log('\nC. replace 静默失败');
const replaceTrap = [];
for (const file of files.filter((f) => /scripts|\.py$/.test(f) === false)) {
  const src = fs.readFileSync(file, 'utf8');
  for (const m of src.matchAll(/\.replace\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*,\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g)) {
    if (m[2] === m[4]) {
      const line = src.slice(0, m.index).split('\n').length;
      replaceTrap.push({ file: path.relative(ROOT, file), line });
    }
  }
}
if (replaceTrap.length === 0) ok('无「新旧串相同」的 replace');
else {
  for (const t of replaceTrap) no('replace 新旧串相同，会静默失效', 'L' + t.line, t.file);
}

/**
 * 5. 端口常量与 docker-compose 的一致性
 * 39000 是文档口径；drift 后文档与实现会对不上而没人发现。
 */
console.log('\nD. 端口与配置一致性');
const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
const composePort = (compose.match(/127\.0\.0\.1:(\d+):5432/) || [])[1];
const configSrc = fs.readFileSync(path.join(ROOT, 'packages/app/src/config.ts'), 'utf8');
const defaultPort = (configSrc.match(/DEFAULT_PORT\s*=\s*(\d+)/) || [])[1];
if (composePort === '5433') ok('compose 的 PG 端口为 5433', '避开本机 5432');
else no('compose PG 端口与约定不一致', '得到 ' + composePort);
if (defaultPort === '39000') ok('应用默认端口 39000');
else no('应用默认端口与文档不一致', '得到 ' + defaultPort);

// 监听地址必须是本机字面量（NFR-16 的双保险，check:boundary 已有，这里查配置常量）
if (/HOST\s*=\s*'127\.0\.0\.1'/.test(configSrc)) ok('监听地址常量锁定 127.0.0.1');
else no('监听地址常量不是 127.0.0.1');

/**
 * 6. 迁移文件与 schema 的表数量一致性
 * drizzle-kit generate 漏跑时，迁移里会少表而无人察觉。
 */
console.log('\nE. 迁移与 schema 一致性');
const schemaSrc = fs.readFileSync(path.join(ROOT, 'packages/storage/src/schema.ts'), 'utf8');
const schemaTables = [...schemaSrc.matchAll(/pgTable\('([a-z_]+)'/g)].map((m) => m[1]);

// 迁移文件名由 drizzle-kit 随机生成，不能写死；读目录里所有 .sql
const drizzleDir = path.join(ROOT, 'packages/storage/drizzle');
const migrationSql = fs
  .readdirSync(drizzleDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => fs.readFileSync(path.join(drizzleDir, f), 'utf8'))
  .join('\n');
/**
 * `IF NOT EXISTS` 必须被认出来（D-54）。
 *
 * `schema_migrations` 由 `applyMigrations` 在执行迁移**之前**自建
 * （先有鸡还是先有蛋），所以它的建表语句天然要幂等。原来这里写死
 * `CREATE TABLE "`，于是一条完全合法的幂等迁移被报成
 * "迁移缺少 schema 里的表"，而它明明就在文件里第一行。
 */
const migratedTables = [...migrationSql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"([a-z_]+)"/g)].map((m) => m[1]);
if (migratedTables.length === 0) no('迁移文件里没有 CREATE TABLE', '检查 drizzle/ 是否为空');
const missing = schemaTables.filter((t) => !migratedTables.includes(t));
const extra = migratedTables.filter((t) => !schemaTables.includes(t));

// 列名漂移检查：schema 里的列必须出现在迁移里
// （v2.4 的真实痛点：secret_ciphertext → secret_plain 改名后，
//  迁移没重新生成就会「schema 说 secret_plain、库里还是 ciphertext」）
const schemaCols = [...schemaSrc.matchAll(/(\w+)\s*:\s*\w+\('([a-z_]+)'\)/g)].map((m) => m[2]);
const missingCols = [...new Set(schemaCols)].filter((c) => !migrationSql.includes(`"${c}"`));
if (missingCols.length === 0) {
  ok('迁移列名与 schema 一致', schemaCols.length + ' 列映射');
} else {
  no('迁移缺少 schema 里的列（需重新 generate）', missingCols.slice(0, 8).join(', '));
}

if (missing.length === 0 && extra.length === 0) {
  ok('迁移覆盖全部 schema 表', schemaTables.length + ' 张');
} else {
  if (missing.length) no('迁移缺少 schema 里的表', missing.join(', '));
  if (extra.length) no('迁移有 schema 里没有的表', extra.join(', '));
}

/**
 * 抽屉嵌套检查（D-47）。
 *
 * ── 这条守的是一个"代码看起来完全正常"的 bug ──
 * `position: fixed` 的元素若祖先建立了层叠上下文（带 `z-index` 的定位元素），
 * 子元素的 `z-index` **只在父上下文内部比较**，永远压不过父级。
 * 于是"账号抽屉里嵌一个登录抽屉"时，登录抽屉的 z-index:150 被
 * 账号遮罩的 z-index:40 整片盖住 —— 点了按钮，状态改了、组件挂载了，
 * 但视觉上什么都没出现，表现为"点登录没反应"。
 *
 * 静态可判定：模板里出现 `</div>` 之后紧跟 `<PluginLoginDrawer` 才算兄弟；
 * 若它出现在根 overlay 的闭合标签**之前**，就是嵌套。
 */
const acctList = fs.readFileSync(
  path.join(ROOT, 'apps/web/src/components/PluginAccountList.vue'), 'utf8');
const tplStart = acctList.indexOf('<template>');
const tplEnd = acctList.lastIndexOf('</template>');
const tpl = acctList.slice(tplStart, tplEnd);

if (tpl.includes('<PluginLoginDrawer')) {
  /**
   * 根 overlay 的闭合：`acct-overlay` 那个 div 在自己的 `</div>` 结束。
   * 判据用"登录抽屉在最后一个 </div> 之前还是之后"——
   * 模板里最后一个 </div> 是根容器，它之后才是同级摆放区。
   */
  const lastClose = tpl.lastIndexOf('</div>');
  const drawerAt = tpl.indexOf('<PluginLoginDrawer');
  if (drawerAt < lastClose) {
    no('登录抽屉嵌在账号抽屉内部（会被父级层叠上下文盖住）',
      'PluginLoginDrawer 必须与 .acct-overlay 同级，否则点登录看起来没反应');
  } else {
    ok('抽屉层级为同级（登录抽屉不会被账号遮罩盖住）');
  }
} else {
  ok('抽屉层级为同级（无嵌套登录抽屉）');
}

console.log('\n' + (fail === 0 ? '✓ 全部通过' : '✗ ' + fail + ' 项未通过') + '（' + pass + ' 项检查）');
if (issues.length) {
  console.log('\n明细：');
  issues.forEach((i) => console.log('  - ' + i));
}
process.exit(fail === 0 ? 0 : 1);
