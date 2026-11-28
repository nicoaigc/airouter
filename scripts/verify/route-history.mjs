/**
 * History 路由的真实浏览器验证（D-60）。
 *
 * ── 为什么这类检查必须用真浏览器 ──
 * hash → history 不是"换个赋值方式"，它改变了与服务器的契约：
 *   · hash 模式：`#` 之后的内容**永远不发往服务器**，所以刷新/直达天然安全
 *   · history 模式：`/logs` 是真实路径，服务器不认识就 404 —— 观感是"刷新白屏"
 * 这条契约无法用单测证明（单测里没有服务器），只能真的发请求、真的刷新。
 *
 * 覆盖：直达、刷新、点侧栏 pushState、前进后退、旧 hash 迁移、
 * 未知路径回落、站内链接不整页刷新。
 *
 * 前置：起全栈（pnpm dev:local，后端 39000 + 前端 39001）。
 * 环境变量同 web-e2e.mjs。
 */
import { spawn } from 'node:child_process';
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
const CHROME = CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('[check:route] 找不到浏览器。设置 CHROME_PATH 指向 Chrome/Edge。');
  process.exit(2);
}
const CDP = Number(process.env.CDP_PORT ?? 9490);
const WEB = process.env.WEB_BASE ?? 'http://127.0.0.1:39001';
const prof=fs.mkdtempSync(path.join(os.tmpdir(),'r-'));
const child=spawn(CHROME,['--headless=new',`--remote-debugging-port=${CDP}`,'--disable-gpu','--no-first-run','--hide-scrollbars',`--user-data-dir=${prof}`,'--window-size=1440,900','about:blank'],{stdio:'ignore'});
for(let i=0;i<80;i++){try{if((await fetch(`http://127.0.0.1:${CDP}/json/version`)).ok)break;}catch{}await new Promise(r=>setTimeout(r,250));}
const list=await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
const ws=new WebSocket(list.find(x=>x.type==='page').webSocketDebuggerUrl);
await new Promise(r=>ws.addEventListener('open',r,{once:true}));
let id=0;const pend=new Map();const errs=[];
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')errs.push(m.params.exceptionDetails?.exception?.description??'exc');if(m.id&&pend.has(m.id)){const{res,rej}=pend.get(m.id);pend.delete(m.id);m.error?rej(new Error(m.error.message)):res(m.result);}});
const send=(method,params={})=>{const i=++id;ws.send(JSON.stringify({id:i,method,params}));return new Promise((res,rej)=>{pend.set(i,{res,rej});setTimeout(()=>{if(pend.has(i)){pend.delete(i);rej(new Error('t'));}},25000);});};
const ev=async(e)=>{const r=await send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});return r.result?.value;};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
await send('Page.enable');await send('Runtime.enable');
await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});

let pass=0,fail=0;
const check=(l,c,x='')=>{ if(c){pass++;console.log('  ✓',l);} else {fail++;console.log('  ✗',l,x);} };

async function nav(url){ await send('Page.navigate',{url}); await sleep(900); }
const state=async()=>({ path: await ev('location.pathname'), hash: await ev('location.hash'),
  title: await ev(`document.querySelector('.page-title, h1, .view h1')?.textContent?.trim()`),
  navActive: await ev(`document.querySelector('.nav-item.is-active')?.textContent?.trim()`) });

console.log('1) 直达各路径（不经过总览）');
for (const p of ['logs','routing','client-keys','config','plugins']) {
  await nav(`${WEB}/`);
  await nav(`${WEB}/${p}`);
  const st=await state();
  check(`直达 /${p} 渲染该页`, st.navActive && st.navActive.length>0 && !st.hash, JSON.stringify(st));
}

console.log('\n2) 刷新（history 模式的核心）');
await nav(`${WEB}/logs`);
const beforeReload = (await state()).navActive;
await send('Page.reload',{ignoreCache:true});
await sleep(1200);
const afterReload = await state();
check('刷新 /logs 仍是该页（不白屏）', afterReload.navActive === beforeReload && !afterReload.hash, JSON.stringify(afterReload));

console.log('\n3) 点侧栏 → pushState');
await nav(`${WEB}/overview`);
const before = await ev('location.pathname');
await ev(`[...document.querySelectorAll('.nav-item')].find(b=>b.textContent.includes('请求日志'))?.click()`);
await sleep(600);
const after = await state();
check('点侧栏改变路径（history）', after.path === '/logs', JSON.stringify(after));
check('点侧栏不产生 hash', after.hash === '', String(after.hash));
check('点侧栏标题已切换', after.navActive?.includes('请求日志'), String(after.navActive));

console.log('\n4) 浏览器后退/前进');
await ev('history.back()'); await sleep(700);
const backSt = await state();
check('后退回到 /overview', backSt.path === '/overview', backSt.path);
check('后退后页面内容跟着变', backSt.navActive === '总览', String(backSt.navActive));
await ev('history.forward()'); await sleep(700);
const fwdSt = await state();
check('前进回到 /logs', fwdSt.path === '/logs' && fwdSt.navActive?.includes('请求日志'), JSON.stringify(fwdSt));

console.log('\n5) 旧 hash 链接迁移');
await nav(`${WEB}/#/alerts`);
await sleep(600);
const mig = await state();
check('旧 /#/alerts 迁到 /alerts', mig.path === '/alerts', JSON.stringify(mig));
check('迁移后 hash 已清空', mig.hash === '', String(mig.hash));
check('迁移后页面是告警页', mig.navActive === '告警', String(mig.navActive));

console.log('\n6) 未知路径回落总览（不白屏）');
await nav(`${WEB}/not-a-real-page`);
const nf = await state();
check('未知路径显示总览', nf.navActive === '总览', JSON.stringify(nf));

console.log('\n7) 站内链接走 SPA（不整页刷新）');
await nav(`${WEB}/guide`);
await ev(`window.__spaMarker = 'alive'`);
await ev(`[...document.querySelectorAll('a[data-route]')].find(a=>a.getAttribute('href')==='/logs')?.click()`);
await sleep(700);
const linkSt = await state();
const marker = await ev('window.__spaMarker');
check('点站内链接到达 /logs', linkSt.path === '/logs', linkSt.path);
check('未整页刷新（window 标记还在）', marker === 'alive', String(marker));

console.log('\n未捕获异常:', errs.length ? errs.slice(0,3) : 'none');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
ws.close(); child.kill();
process.exit(fail===0 && errs.length===0 ? 0 : 1);
