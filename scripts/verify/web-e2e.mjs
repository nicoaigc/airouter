/**
 * 前端真实交互验证：点按钮、填表单、查结果。
 *
 * 为什么必须有这个脚本：截图只能证明"渲染出来了"，不能证明"点了有用"。
 * 本轮就靠它抓到一个只有真浏览器才看得见的 bug ——
 * 三个账户的 Key 数全显示 4（关联子查询退化成全表计数），
 * 而单元测试当时只断言了"字段存在"，全表计数也能通过。
 *
 * 前置：需要先起全栈（后端 39000 + 前端 39001）。
 *   pnpm dev:demo
 *
 * 环境变量：
 *   CHROME_PATH   浏览器可执行文件路径（默认探测常见位置）
 *   WEB_BASE      前端地址，默认 http://127.0.0.1:39001
 *   CDP_PORT      调试端口，默认 9461
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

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
  console.error('[web-e2e] 找不到浏览器。请设置 CHROME_PATH 指向 Chrome/Edge 可执行文件。');
  console.error('  候选路径：');
  for (const c of CANDIDATES) console.error('   -', c);
  process.exit(2);
}

const WEB_BASE = process.env.WEB_BASE ?? 'http://127.0.0.1:39001';
const CDP = Number(process.env.CDP_PORT ?? 9461);
const prof=fs.mkdtempSync(path.join(os.tmpdir(),'e-'));
const child=spawn(CHROME,['--headless=new',`--remote-debugging-port=${CDP}`,'--disable-gpu','--no-first-run','--hide-scrollbars',`--user-data-dir=${prof}`,'--window-size=1440,1000','about:blank'],{stdio:'ignore'});
for(let i=0;i<80;i++){try{if((await fetch(`http://127.0.0.1:${CDP}/json/version`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,250));}
const list=await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
const ws=new WebSocket(list.find(x=>x.type==='page').webSocketDebuggerUrl);
await new Promise(r=>ws.addEventListener('open',r,{once:true}));
let id=0;const pend=new Map();const errs=[];
ws.addEventListener('message',e=>{
  const m=JSON.parse(e.data);
  if(m.method==='Runtime.exceptionThrown') errs.push(m.params.exceptionDetails?.exception?.description??'exc');
  if(m.id&&pend.has(m.id)){const{res,rej}=pend.get(m.id);pend.delete(m.id);m.error?rej(new Error(m.error.message)):res(m.result);}
});
const send=(m,p={})=>{const i=++id;ws.send(JSON.stringify({id:i,method:m,params:p}));return new Promise((res,rej)=>{pend.set(i,{res,rej});setTimeout(()=>{if(pend.has(i)){pend.delete(i);rej(new Error(m+' timeout'));}},25000);});};
const evalJs=async(expr)=>{const r=await send('Runtime.evaluate',{expression:expr,awaitPromise:true,returnByValue:true});return r.result?.value;};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));

/**
 * 条件轮询，替代固定 sleep。
 *
 * 旧版有 29 处 sleep 共 31.7 s，其中大部分是"猜页面要 1.2~2 s 才渲染完"。
 * 在慢机器上会偶发读到空 DOM 而误红，在快机器上又白等。改为等到目标
 * 条件成立就立刻继续：既更稳，又省掉绝大部分等待。
 *
 * 超时不抛异常 —— 返回 null 让对应 check 判失败，脚本仍能正常收尾关掉
 * Chrome（顶层 await 里抛错会留下孤儿进程）。
 */
const waitFor=async(expr,{timeoutMs=10000,intervalMs=80,label=expr}={})=>{
  const t0=Date.now();
  for(;;){
    let v;
    try { v=await evalJs(expr); } catch (err) {
      console.log('  ⚠ 求值失败:',String(err?.message ?? err).slice(0,100));
      return null;
    }
    if(v) return v;
    if(Date.now()-t0>timeoutMs){
      console.log('  ⚠ 等待超时:',String(label).slice(0,100));
      return null;
    }
    await sleep(intervalMs);
  }
};

/** 等目标 hash 生效且目标条件成立，避免读到上一个页面的 DOM。 */
const waitPage=(hash,expr,opts={})=>waitFor(
  `location.hash === '#/${hash}' && (${expr})`,
  {label:`${hash}: ${expr}`,...opts}
);

/** 每次运行用唯一名字 + 相对行数，连跑不会因为数据累积而误报。 */
const RUN=Date.now().toString(36);
const ACCOUNT=`e2e-${RUN}`;
const CLIENT=`e2e-client-${RUN}`;
const KEY=`sk-e2e-${RUN}-1234`;

await send('Page.enable'); await send('Runtime.enable');

let pass=0,fail=0;
const check=(label,cond,extra='')=>{ if(cond){pass++;console.log('  ✓',label);} else {fail++;console.log('  ✗',label,extra);} };

/**
 * 前置检查：确认演示数据已加载。
 *
 * 只要求「至少 3 行」而不是「恰好 3 行」——脚本会真实新建账户 / Key，
 * 旧版断言写死 3 / 4 行，连跑第二次就变红。现在改用相对计数，
 * 连跑也稳定；演示库是内存库，重启 pnpm dev:demo 即恢复初始种子。
 */
console.log('0) 前置检查：演示数据是否已加载');
await send('Page.navigate',{url:`${WEB_BASE}/#/suppliers`});
const probeCount=await waitPage('suppliers',`document.querySelectorAll('.tbl__row').length`,{timeoutMs:12000});
if(probeCount===null || probeCount<3){
  console.error(
    `\n[web-e2e] 中止：供应商页有 ${probeCount} 行，本脚本需要至少 3 行演示数据。\n` +
    '  请用带演示数据的命令启动：\n' +
    '    pnpm dev:demo          # 后端 39000 + 前端 39001，含演示数据\n' +
    '  然后重跑：pnpm check:web\n'
  );
  ws.close(); child.kill();
  process.exit(2);
}
check('演示数据已加载（>=3 行）', true);

console.log('1) 供应商页：真实新建账户');
const beforeCount=Number(probeCount);
check('初始行数已记录（>=3）', beforeCount>=3, String(beforeCount));

// 点「新建账户」
await evalJs(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('新建账户')).click()`);
const dialogOpen=await waitFor(`!!document.querySelector('[aria-label="账户表单"]')`);
check('弹窗打开', !!dialogOpen);

// 填表单（保留 50 ms 让 v-model 吃下 input 事件）
await evalJs(`(() => {
  const inputs = document.querySelectorAll('[aria-label="账户表单"] input');
  const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', {bubbles:true})); };
  set(inputs[0], ${JSON.stringify(ACCOUNT)});
  set(inputs[1], 'openai_compatible');
  set(inputs[2], 'https://e2e.example.com/v1');
})()`);
await sleep(50);
// 点创建
await evalJs(`[...document.querySelectorAll('[aria-label="账户表单"] button')].find(b=>b.textContent.trim()==='创建').click()`);
const afterCount=await waitFor(
  `(() => { const n=document.querySelectorAll('.tbl__row').length; return n===${beforeCount+1} ? n : 0; })()`
);
check('创建后行数 +1', afterCount===beforeCount+1, String(afterCount));
const hasNew=await waitFor(`document.body.textContent.includes(${JSON.stringify(ACCOUNT)})`);
check('新账户出现在表格', !!hasNew);
const toastOk=await waitFor(`!!document.querySelector('.toast--ok')`);
check('出现成功提示', !!toastOk);

console.log('2) 供应商页：Key 抽屉');
await evalJs(`(() => {
  const rows=[...document.querySelectorAll('.tbl__row')];
  const target=rows.find(r=>r.textContent.includes(${JSON.stringify(ACCOUNT)}));
  [...target.querySelectorAll('button')].find(b=>b.textContent.trim()==='Keys').click();
})()`);
const drawerOpen=await waitFor(`!!document.querySelector('.drawer')`);
check('抽屉打开', !!drawerOpen);
const emptyHint=await waitFor(`document.querySelector('.drawer__body')?.textContent.includes('还没有 Key')`);
check('空态提示正确', !!emptyHint);

// 添加 Key
await evalJs(`(() => {
  const inputs=document.querySelectorAll('.add-key input');
  const set=(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));};
  set(inputs[0],${JSON.stringify(KEY)});
})()`);
await sleep(50);
await evalJs(`[...document.querySelectorAll('.add-key button')].find(b=>b.textContent.includes('添加')).click()`);
const keyShown=await waitFor(`document.querySelector('.drawer__body')?.textContent.includes('****1234')`);
check('Key 以掩码显示', !!keyShown);
const noPlain=await evalJs(`!document.querySelector('.drawer__body').textContent.includes(${JSON.stringify(KEY)})`);
check('页面不含明文', !!noPlain);

console.log('3) 路由页：拖动排序（上移按钮）');
await send('Page.navigate',{url:`${WEB_BASE}/#/routing`});
const firstBefore=await waitPage('routing',
  `document.querySelectorAll('.bind-item').length >= 2 && document.querySelector('.bind-item .bind-item__account')?.textContent.trim()`
);
check('首个候选是 modelscope', firstBefore==='modelscope', String(firstBefore));

// 点第二行的上移
await evalJs(`(() => {
  const items=[...document.querySelectorAll('.bind-item')];
  const btns=[...items[1].querySelectorAll('button')];
  btns.find(b=>b.getAttribute('aria-label')==='上移一位').click();
})()`);
const firstAfter=await waitFor(
  `document.querySelector('.bind-item .bind-item__account')?.textContent.trim() === 'cursor-subscription'`
);
check('上移后首个变成 cursor-subscription', !!firstAfter);

// 移回去
await evalJs(`(() => {
  const items=[...document.querySelectorAll('.bind-item')];
  const btns=[...items[0].querySelectorAll('button')];
  btns.find(b=>b.getAttribute('aria-label')==='下移一位').click();
})()`);
const restored=await waitFor(
  `document.querySelector('.bind-item .bind-item__account')?.textContent.trim() === 'modelscope'`
);
check('下移后恢复 modelscope', !!restored);

console.log('4) 客户端 Key：一次性明文');
await send('Page.navigate',{url:`${WEB_BASE}/#/client-keys`});
await waitPage('client-keys',`[...document.querySelectorAll('button')].some(b=>b.textContent.includes('新建 Key'))`);
await evalJs(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('新建 Key')).click()`);
await waitFor(`!!document.querySelector('[aria-label="新建客户端 Key"] input')`);
await evalJs(`(() => {
  const input=document.querySelector('[aria-label="新建客户端 Key"] input');
  input.value=${JSON.stringify(CLIENT)}; input.dispatchEvent(new Event('input',{bubbles:true}));
})()`);
await sleep(50);
await evalJs(`[...document.querySelectorAll('[aria-label="新建客户端 Key"] button')].find(b=>b.textContent.trim()==='创建').click()`);
const secretShown=await waitFor(`document.querySelector('.secret-box__text')?.textContent?.startsWith('sk-airouter-')`);
check('显示一次性明文', !!secretShown);
// 点空白处不应关闭
await evalJs(`document.querySelector('.overlay').click()`);
await sleep(150);
const stillOpen=await evalJs(`!!document.querySelector('.secret-box')`);
check('点遮罩不关闭（防止误丢明文）', !!stillOpen);
// 点「我已保存」才关
await evalJs(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('我已保存')).click()`);
const closed=await waitFor(`!document.querySelector('.secret-box')`);
check('点「我已保存」后关闭', !!closed);
const listHasName=await waitFor(`document.body.textContent.includes(${JSON.stringify(CLIENT)})`);
check('列表出现新 Key', !!listHasName);

console.log('5) 删除确认框');
await send('Page.navigate',{url:`${WEB_BASE}/#/suppliers`});
await waitPage('suppliers',
  `[...document.querySelectorAll('.tbl__row')].some(r=>r.textContent.includes(${JSON.stringify(ACCOUNT)}))`
);
await evalJs(`(() => {
  const rows=[...document.querySelectorAll('.tbl__row')];
  const t=rows.find(r=>r.textContent.includes(${JSON.stringify(ACCOUNT)}));
  [...t.querySelectorAll('button')].find(b=>b.textContent.trim()==='删除').click();
})()`);
const confirmOpen=await waitFor(`!!document.querySelector('[role="alertdialog"]')`);
check('删除弹出确认框', !!confirmOpen);
const hasDetail=await evalJs(`document.querySelector('.dialog__detail')?.textContent?.includes('别名绑定')`);
check('确认框说明连带影响', !!hasDetail);
// 取消
await evalJs(`[...document.querySelectorAll('[role="alertdialog"] button')].find(b=>b.textContent.trim()==='取消').click()`);
const stillThere=await waitFor(
  `!document.querySelector('[role="alertdialog"]') && document.body.textContent.includes(${JSON.stringify(ACCOUNT)})`
);
check('取消后未删除', !!stillThere);

console.log('6) 新增页面：导航可达与真实交互（FR-06/20/21/23~28）');
await send('Page.navigate',{url:`${WEB_BASE}/#/guide`});
const navCount=await waitPage('guide',
  `(() => { const n=document.querySelectorAll('.nav-item').length; return n===10 ? n : 0; })()`
);
check('侧栏导航 10 项', navCount===10, String(navCount));

const pages = [
  ['guide','使用指南'], ['alerts','告警'], ['config','系统配置'],
  ['catalog','模型目录'], ['plugins','插件管理'],
];
for (const [hash,title] of pages) {
  await send('Page.navigate',{url:`${WEB_BASE}/#/${hash}`});
  const t=await waitPage(hash,
    `document.querySelector('.page-title')?.textContent.trim() === ${JSON.stringify(title)} && document.querySelector('.page-title')?.textContent.trim()`
  );
  check(`${title}页渲染`, t===title, String(t));
}

// 告警页：派生告警的 KPI 骨架（无数据时也必须显示，不能一片空白）
await send('Page.navigate',{url:`${WEB_BASE}/#/alerts`});
const alertKpi=await waitPage('alerts',
  `(() => { const n=document.querySelectorAll('.kpi-grid .kpi').length; return n===4 ? n : 0; })()`
);
check('告警页 4 个 KPI 卡', alertKpi===4, String(alertKpi));

// 系统配置页：导出 / 导入 / 操作留痕三块都在（FR-06 界面可达）
await send('Page.navigate',{url:`${WEB_BASE}/#/config`});
const cfgText=await waitPage('config',
  `document.body.textContent.includes('导出配置') && document.body.textContent.includes('导入配置') && document.body.textContent`
);
check('配置页含导出/导入/操作留痕',
  !!cfgText && cfgText.includes('导出配置') && cfgText.includes('导入配置') && cfgText.includes('操作留痕'));
const hasImportInput=await waitFor(`!!document.querySelector('textarea[aria-label="导入包 JSON"]')`);
check('导入包输入框存在', !!hasImportInput);

// D-18：日志容量卡片（双阈值口径 / 进度条 / 自动周期）
const capTitle=await waitFor(
  `[...document.querySelectorAll('.card__title')].map(e=>e.textContent).find(t=>t.includes('数据保留')) || ''`
);
check('数据保留与容量卡片渲染', !!capTitle && capTitle.includes('数据保留与容量'), String(capTitle));
const hasCapBar=await waitFor(`!!document.querySelector('.cap__bar')`);
check('日志容量进度条渲染', !!hasCapBar);
const capText=await evalJs(`document.querySelector('.cap')?.parentElement?.textContent || ''`);
check('容量卡片说明双阈值、1 分钟周期与有界追赶',
  !!capText && capText.includes('先触发者') && capText.includes('1 分钟') && capText.includes('追赶'),
  String(capText).slice(0, 120));
const capRatio=await evalJs(`document.querySelector('.cap__bar')?.getAttribute('aria-valuenow') || ''`);
check('容量占比有数值', /^\d+$/.test(String(capRatio)), String(capRatio));

// FR-06 真实交互：点导出 → 成功提示
await evalJs(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('导出 JSON')).click()`);
const exportToast=await waitFor(
  `document.querySelector('.toast--ok')?.textContent?.includes('已导出') && document.querySelector('.toast--ok')?.textContent`
);
check('导出配置触发成功提示', !!exportToast && exportToast.includes('已导出'), String(exportToast));

// FR-06 真实交互：粘贴空包 → dry-run 预览（零写入）
await evalJs(`(() => {
  const ta = document.querySelector('textarea[aria-label="导入包 JSON"]');
  const bundle = { formatVersion:1, exportedAt:new Date().toISOString(), schemaHint:'airouter-m1', accounts:[], aliases:[], providerTypes:[] };
  ta.value = JSON.stringify(bundle);
  ta.dispatchEvent(new Event('input',{bubbles:true}));
})()`);
await sleep(50);
await evalJs(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='预览').click()`);
const planShown=await waitFor(`!!document.querySelector('.plan')`);
check('导入 dry-run 返回预览计划', !!planShown);

// 模型目录与插件页的关键控件
await send('Page.navigate',{url:`${WEB_BASE}/#/catalog`});
const catalogBtn=await waitPage('catalog',
  `[...document.querySelectorAll('button')].some(b=>b.textContent.includes('拉取目录'))`
);
check('目录页有拉取按钮', !!catalogBtn);
await send('Page.navigate',{url:`${WEB_BASE}/#/plugins`});
const pluginNotice=await waitPage('plugins',
  `document.body.textContent.includes('不运行插件自带代码')`
);
check('插件页说明声明式边界', !!pluginNotice);

/**
 * 第 7 组：滚动可达性（回归「页面超长无法滚动」）。
 *
 * 这个 bug 有两个叠加成因，都属于"CSS 看起来对但实际不生效"，光看代码发现不了：
 *  1. `.shell` 用了 `min-height: 100vh`，内容超长时会真的长过视口，
 *     而 `body{overflow:hidden}` 又禁掉整页滚动 → 超出的内容永远看不到
 *  2. flex 子项默认 `min-height:auto` 不会收缩，`.view{overflow-y:auto}` 成了摆设；
 *     而且当时 `.view` 这个 class 压根没挂在任何元素上（10 个 View 根元素都是裸 section）
 *
 * 所以要断言**行为**：内容超长时，`.view` 必须真的能滚动。
 * 只断言"有 overflowY:auto"是不够的 —— 那正是当初那条死代码的状态。
 */
console.log('\n7) 滚动可达性（内容超长必须可滚）');
for (const page of ['config', 'logs', 'guide']) {
  await send('Page.navigate', { url: `${WEB_BASE}/#/${page}` });
  const ready = await waitPage(page, `!!document.querySelector('.view')`, { timeoutMs: 8000 });
  if (!ready) { check(`${page} 页滚动容器存在`, false); continue; }

  const m = await evalJs(`(()=>{
    const v=document.querySelector('.view');
    const before=v.scrollTop;
    v.scrollBy(0,200);            // 用 scrollBy：直接赋 scrollTop 会被滚动锚定打断
    const after=v.scrollTop;
    v.scrollTop=0;
    return { sh:v.scrollHeight, ch:v.clientHeight, moved:after-before,
             ov:getComputedStyle(v).overflowY };
  })()`);

  check(`${page} 页有 .view 滚动容器`, !!m && m.ov === 'auto', JSON.stringify(m));
  // 内容不超长时允许不滚动；超长则必须能滚
  const needScroll = m && m.sh > m.ch + 1;
  check(
    `${page} 页内容超长时可滚动`,
    !needScroll || m.moved > 0,
    `内容=${m?.sh} 可视=${m?.ch} 实际滚动=${m?.moved}`,
  );
}

// 整页不应该自己滚（滚动只发生在 .view 内部）
const docScroll = await evalJs(`document.documentElement.scrollHeight > innerHeight + 1`);
check('整页本身不滚动（滚动收敛在 .view 内）', docScroll === false, String(docScroll));

console.log('\n未捕获异常:', errs.length ? errs.slice(0,3) : 'none');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
ws.close(); child.kill();
process.exit(fail===0 && errs.length===0 ? 0 : 1);
