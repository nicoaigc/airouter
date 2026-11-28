/**
 * 主题切换与非原生控件的真实浏览器验证。
 *
 * ── 为什么必须用真浏览器 ──
 * 这一轮改的全是"看得见但单测测不到"的东西：
 *   · 亮色主题下文字对比度够不够（不能靠读 CSS 推断实际绘制结果）
 *   · 原生 `<select>` 的选项弹层是否真的不再出现（它由系统绘制）
 *   · 手动选主题后系统变色是否**不**跟着变（这是"覆盖"的定义）
 * 静态检查和单测只能证明代码写了什么，证明不了屏幕上发生了什么。
 *
 * 前置：起全栈（后端 39000 + 前端 39001）。
 *   pnpm dev:local
 *
 * 环境变量同 web-e2e.mjs：CHROME_PATH / WEB_BASE / CDP_PORT。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const CHROME = CANDIDATES.find((p) => existsSync(p));
if (!CHROME) {
  console.error('[check:theme] 找不到浏览器。设置 CHROME_PATH 指向 Chrome/Edge。');
  process.exit(2);
}

const WEB_BASE = process.env.WEB_BASE ?? 'http://127.0.0.1:39001';
const CDP = Number(process.env.CDP_PORT ?? 9462);
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-'));
const child = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP}`,
    '--disable-gpu',
    '--no-first-run',
    '--hide-scrollbars',
    `--user-data-dir=${prof}`,
    '--window-size=1440,1000',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

for (let i = 0; i < 80; i += 1) {
  try {
    if ((await fetch(`http://127.0.0.1:${CDP}/json/version`)).ok) break;
  } catch {
    /* 还没起来 */
  }
  await new Promise((r) => setTimeout(r, 250));
}

const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
const ws = new WebSocket(list.find((x) => x.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pend = new Map();
const errs = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') {
    errs.push(m.params.exceptionDetails?.exception?.description ?? 'exc');
  }
  if (m.id && pend.has(m.id)) {
    const { res, rej } = pend.get(m.id);
    pend.delete(m.id);
    m.error ? rej(new Error(m.error.message)) : res(m.result);
  }
});

const send = (method, params = {}) => {
  const i = ++id;
  ws.send(JSON.stringify({ id: i, method, params }));
  return new Promise((res, rej) => {
    pend.set(i, { res, rej });
    setTimeout(() => {
      if (pend.has(i)) {
        pend.delete(i);
        rej(new Error(`${method} timeout`));
      }
    }, 25000);
  });
};

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  });
  return r.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waitFor = async (expr, { timeoutMs = 10000, intervalMs = 80, label = expr } = {}) => {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await evalJs(expr);
    } catch (err) {
      console.log('  ⚠ 求值失败:', String(err?.message ?? err).slice(0, 100));
      return null;
    }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) {
      console.log('  ⚠ 等待超时:', String(label).slice(0, 100));
      return null;
    }
    await sleep(intervalMs);
  }
};

let pass = 0;
let fail = 0;
const check = (label, cond, extra = '') => {
  if (cond) {
    pass += 1;
    console.log('  ✓', label);
  } else {
    fail += 1;
    console.log('  ✗', label, extra);
  }
};

await send('Page.enable');
await send('Runtime.enable');
/**
 * 关掉缓存，确保拿到的是当前构建产物而不是上一次的 ——
 * 否则改完 CSS 刷新看到的还是旧样式，会误判"改了没生效"。
 */
await send('Network.enable');
await send('Network.setCacheDisabled', { cacheDisabled: true });

/* ── 1. 首屏：主题在挂载前就已应用 ─────────────────────────── */

console.log('1) 首屏主题');
await send('Page.navigate', { url: `${WEB_BASE}/overview` });
await waitFor(`document.querySelector('.shell') !== null`, { label: 'shell 渲染' });

const initialTheme = await evalJs(`document.documentElement.dataset.theme`);
check('html[data-theme] 已被设置（不是空）', initialTheme === 'light' || initialTheme === 'dark', String(initialTheme));

/* ── 2. 切换按钮存在且可用 ────────────────────────────────── */

console.log('\n2) 切换按钮');
const hasToggle = await evalJs(`document.querySelectorAll('.theme-toggle').length`);
check('侧栏有主题切换按钮', hasToggle === 1, String(hasToggle));

const labelText = await evalJs(`document.querySelector('.theme-toggle__label')?.textContent?.trim()`);
check(
  '按钮写明当前模式（跟随系统/亮色/暗色）',
  ['跟随系统', '亮色', '暗色'].includes(labelText),
  String(labelText),
);

/* ── 3. 三态循环 ──────────────────────────────────────────── */

console.log('\n3) 三态循环');
/**
 * 断言"三次点击回到起点"必须**先记录起点**。
 * 上一版硬写 seen[0]!==seen[2]，但起点若已持久化为 dark，
 * 三次点击是 dark→system→light→dark，seen 恰好首尾相同 ——
 * 那是正确行为被测试判错（测试的锅，不是产品的）。
 */
const startLabel = await evalJs(`document.querySelector('.theme-toggle__label')?.textContent?.trim()`);
const seen = [startLabel];
for (let i = 0; i < 3; i += 1) {
  await evalJs(`document.querySelector('.theme-toggle').click()`);
  await sleep(180);
  seen.push(await evalJs(`document.querySelector('.theme-toggle__label')?.textContent?.trim()`));
}
check('点击三次回到起点（三态循环）',
  seen[0] === seen[3] && seen[1] !== seen[0] && seen[2] !== seen[1],
  seen.join(' → '));

/* ── 4. 强制亮色：底色必须是亮的 ──────────────────────────── */

console.log('\n4) 亮色主题');
/* 先点到 light */
for (let i = 0; i < 3; i += 1) {
  const cur = await evalJs(`document.documentElement.dataset.theme === 'light' && document.querySelector('.theme-toggle__label')?.textContent?.trim() === '亮色'`);
  if (cur) break;
  await evalJs(`document.querySelector('.theme-toggle').click()`);
  await sleep(160);
}

const light = await evalJs(`(() => {
  const cs = getComputedStyle(document.body);
  return {
    theme: document.documentElement.dataset.theme,
    bg: cs.backgroundColor,
    fg: cs.color,
    scheme: getComputedStyle(document.documentElement).colorScheme,
  };
})()`);
check('data-theme=light', light?.theme === 'light', JSON.stringify(light?.theme));
/**
 * 判定"亮"用通道值而不是字符串匹配：`rgb(255,255,255)` 与 `rgba(...)`
 * 两种写法都会出现，硬比字符串很脆。取三个通道均值 > 200 即为亮底。
 */
const lightBgAvg = (() => {
  const m = String(light?.bg ?? '').match(/\d+/g);
  if (!m || m.length < 3) return -1;
  return (Number(m[0]) + Number(m[1]) + Number(m[2])) / 3;
})();
check('亮色下 body 底色确实是亮的', lightBgAvg > 200, `均值=${lightBgAvg} bg=${light?.bg}`);
check('亮色下 color-scheme=light（滚动条等系统绘制部分跟随）', light?.scheme === 'light', String(light?.scheme));

/* 文字与背景要有足够对比：粗算 WCAG 对比度 */
const contrast = await evalJs(`(() => {
  const parse = (s) => { const m = String(s).match(/[\\d.]+/g); return m ? m.slice(0,3).map(Number) : null; };
  const lum = (rgb) => {
    const f = rgb.map((v) => { const x = v/255; return x <= .03928 ? x/12.92 : Math.pow((x+.055)/1.055, 2.4); });
    return .2126*f[0] + .7152*f[1] + .0722*f[2];
  };
  const cs = getComputedStyle(document.body);
  const a = parse(cs.backgroundColor), b = parse(cs.color);
  if (!a || !b) return null;
  const l1 = lum(a), l2 = lum(b);
  const hi = Math.max(l1,l2), lo = Math.min(l1,l2);
  return Math.round(((hi+.05)/(lo+.05))*10)/10;
})()`);
check('亮色下正文对比度 ≥ 7（AAA 正文）', typeof contrast === 'number' && contrast >= 7, String(contrast));

/* ── 5. 强制暗色：底色必须是暗的 ──────────────────────────── */

console.log('\n5) 暗色主题');
for (let i = 0; i < 3; i += 1) {
  const cur = await evalJs(`document.querySelector('.theme-toggle__label')?.textContent?.trim() === '暗色'`);
  if (cur) break;
  await evalJs(`document.querySelector('.theme-toggle').click()`);
  await sleep(160);
}
const dark = await evalJs(`(() => {
  const cs = getComputedStyle(document.body);
  return { theme: document.documentElement.dataset.theme, bg: cs.backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme };
})()`);
const darkBgAvg = (() => {
  const m = String(dark?.bg ?? '').match(/\d+/g);
  if (!m || m.length < 3) return 999;
  return (Number(m[0]) + Number(m[1]) + Number(m[2])) / 3;
})();
check('data-theme=dark', dark?.theme === 'dark', String(dark?.theme));
check('暗色下 body 底色确实是暗的', darkBgAvg < 60, `均值=${darkBgAvg} bg=${dark?.bg}`);
check('暗色下 color-scheme=dark', dark?.scheme === 'dark', String(dark?.scheme));

/* ── 6. 持久化：刷新后保持手动选择 ─────────────────────────── */

console.log('\n6) 持久化');
await send('Page.navigate', { url: `${WEB_BASE}/overview` });
await waitFor(`document.querySelector('.shell') !== null`, { label: 'reload' });
const afterReload = await evalJs(`document.documentElement.dataset.theme`);
check('刷新后仍是暗色（手动选择已持久化）', afterReload === 'dark', String(afterReload));

/* ── 7. 零原生控件 ────────────────────────────────────────── */

console.log('\n7) 非原生控件');
const PAGES = ['overview', 'suppliers', 'routing', 'client-keys', 'logs', 'guide', 'alerts', 'config', 'catalog', 'plugins'];
let nativeFounds = [];
for (const p of PAGES) {
  await send('Page.navigate', { url: `${WEB_BASE}/${p}` });
  await waitFor(`location.pathname === '/${p}' && document.querySelector('.view') !== null`, { label: p });
  await sleep(120);
  /**
   * `input[type=checkbox]` 要排除 AppCheckbox 内部那个 —— 它是**故意保留**的
   * （opacity:0 覆盖在自绘标记上，为的是保住表单语义与键盘可达）。
   * 判据是"是否在 .cb 内部"。
   */
  const found = await evalJs(`(() => {
    const out = [];
    document.querySelectorAll('select').forEach((el) => out.push('select'));
    document.querySelectorAll('input[type=checkbox]').forEach((el) => {
      if (!el.closest('.cb')) out.push('checkbox(裸)');
    });
    document.querySelectorAll('input[type=file]').forEach((el) => {
      if (!el.closest('.filepick')) out.push('file(裸)');
    });
    return out;
  })()`);
  if (found && found.length > 0) nativeFounds.push(`${p}: ${found.join(',')}`);
}
check('十个页面均无裸原生 select / checkbox / file', nativeFounds.length === 0, nativeFounds.join(' | '));

/* ── 8. 自绘下拉真的能选 ──────────────────────────────────── */

console.log('\n8) 自绘下拉可用');
await send('Page.navigate', { url: `${WEB_BASE}/logs` });
await waitFor(`document.querySelector('.sel__trigger') !== null`, { label: 'logs 下拉出现' });

/**
 * 点击后必须**等一拍**再读 aria-expanded：`.click()` 只是派发事件，
 * Vue 的响应式更新在微任务里，同步读还停在旧值 ——
 * 上一版就是这样误报"浮层没展开"，而选项明明已经能点了。
 */
await evalJs(`document.querySelector('.sel__trigger').click()`);
await waitFor(`document.querySelectorAll('.sel__list').length === 1`, { label: '浮层展开' });
const opened = await evalJs(`(() => ({
  expanded: document.querySelector('.sel__trigger')?.getAttribute('aria-expanded'),
}))()`);
const listVisible = await evalJs(`document.querySelectorAll('.sel__list .sel__opt').length`);
check('点击后浮层展开', opened?.expanded === 'true', JSON.stringify(opened));
check('浮层里有选项（≥2）', listVisible >= 2, String(listVisible));

/**
 * 选第二项。必须派发 **pointerdown** 而不是 click ——
 * 实现用 pointerdown 是有原因的（见 AppSelect.vue 里 onOptionPointerDown
 * 的注释：click 会在浮层被移除后继续落到触发器上，导致重新打开）。
 * 这里若用 click，测的就不是真实用户的交互路径。
 */
const picked = await evalJs(`(() => {
  const opts = document.querySelectorAll('.sel__list .sel__opt');
  const target = opts[1];
  const label = target?.textContent?.trim();
  target?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  return label;
})()`);
await sleep(160);
const triggerText = await evalJs(`document.querySelector('.sel__trigger .sel__text')?.textContent?.trim()`);
check('选中项回填到触发器', !!picked && triggerText === picked, `点了 ${picked}，显示 ${triggerText}`);
check('选完浮层关闭', (await waitFor(`document.querySelectorAll('.sel__list').length === 0`, { timeoutMs: 3000, label: '浮层关闭' })) !== null);

/* ── 9. 键盘操作 ──────────────────────────────────────────── */

console.log('\n9) 键盘可达');
const kb = await evalJs(`(() => {
  const t = document.querySelector('.sel__trigger');
  t.focus();
  const focused = document.activeElement === t;
  t.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  return { focused };
})()`);
await sleep(140);
const kbOpen = await evalJs(`document.querySelectorAll('.sel__list').length`);
check('触发器可获得焦点', kb?.focused === true, JSON.stringify(kb));
check('按 ↓ 能打开浮层', kbOpen === 1, String(kbOpen));

const kbEsc = await evalJs(`(() => {
  const t = document.querySelector('.sel__trigger');
  t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return document.activeElement === t;
})()`);
await sleep(140);
check('Esc 关闭并把焦点还给触发器', kbEsc === true && (await evalJs(`document.querySelectorAll('.sel__list').length`)) === 0);

/* ── 10. 复选框你真的能勾 ─────────────────────────────────── */

console.log('\n10) 自绘复选框');
await send('Page.navigate', { url: `${WEB_BASE}/config` });
await waitFor(`document.querySelector('.view') !== null`, { label: 'config' });
const cbOk = await evalJs(`(() => {
  const cb = document.querySelector('.cb');
  if (!cb) return { skip: true };
  const input = cb.querySelector('.cb__native');
  const before = input.checked;
  cb.querySelector('.cb__box')?.click();
  return { skip: false, before, after: input.checked, hidden: getComputedStyle(input).opacity };
})()`);
if (cbOk?.skip) {
  check('配置页有可交互复选框（此页无则跳过）', true, 'skip');
} else {
  check('点自绘标记能切换勾选状态', cbOk.before !== cbOk.after, JSON.stringify(cbOk));
  check('原生 input 仍存在但不可见（保住表单语义）', Number(cbOk.hidden) === 0, String(cbOk.hidden));
}

console.log('\n未捕获异常:', errs.length ? errs.slice(0, 3) : 'none');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
ws.close();
child.kill();
process.exit(fail === 0 && errs.length === 0 ? 0 : 1);
