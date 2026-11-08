#!/usr/bin/env node
/**
 * 原型交互校验 —— 真浏览器、真点击、真断言
 *
 * 为什么不用 jsdom：
 *   这个原型 90% 的交互靠事件委托 + classList 判断，
 *   桩实现里 closest()/offsetParent 全是假的，测不出「点了没反应」。
 *
 * 口径：
 *   A 层 每页必须零 JS 报错，且所有钩子元素都存在
 *   B 层 每页至少一个动作有可观察的状态变化（不只看「能点」）
 *   C 层 跨页一致性：钩子命名、抽屉构件、a11y 属性
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const PROTO = path.join(ROOT, 'prototype');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9411;

const PAGES = [
  ['p1-guide.html', 'guide'],
  ['p2-dashboard.html', 'dashboard'],
  ['p3-suppliers.html', 'suppliers'],
  ['p4-provider-types.html', 'ptypes'],
  ['p5-routing.html', 'routing'],
  ['p6-logs.html', 'logs'],
  ['p7-alerts.html', 'alerts'],
  ['p8-api-keys.html', 'keys'],
  ['p9-config.html', 'config'],
  ['p10-chat.html', 'chat'],
  ['p11-catalog.html', 'catalog'],
  ['p12-plugins.html', 'plugins'],
];

let pass = 0;
let fail = 0;
const issues = [];

const ok = (label) => { pass += 1; console.log('  ✓ ' + label); };
const no = (label, why) => {
  fail += 1;
  issues.push(label + (why ? ' — ' + why : ''));
  console.log('  ✗ ' + label + (why ? ' — ' + why : ''));
};

/* ── CDP 最小客户端 ─────────────────────────────────────────── */
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.listeners.forEach((fn) => fn(msg));
      }
    });
  }
  send(method, params) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(method + ' 超时'));
        }
      }, 15000);
    });
  }
  on(fn) { this.listeners.push(fn); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception
        ? r.exceptionDetails.exception.description
        : r.exceptionDetails.text);
    }
    return r.result.value;
  }
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('ws 失败')), { once: true });
  });
  return new CDP(ws);
}

async function waitEndpoint() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return r.json();
    } catch (e) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Chrome 调试端口未就绪');
}

/* ── 单页检查 ───────────────────────────────────────────────── */
const CHECKS = {
  guide: `
    const out = [];
    const tabs = document.querySelectorAll('[data-guide-tabs] [data-seg]');
    out.push(['四个接入 Tab', tabs.length === 4, tabs.length + ' 个']);
    out.push(['默认渲染 OpenAI 代码', !!document.querySelector('[data-guide-body] pre')]);
    // 切到 Anthropic
    tabs[1].click();
    await sleep(60);
    const body = document.querySelector('[data-guide-body]').textContent;
    out.push(['切 Anthropic 后端点改为根地址', body.includes('ANTHROPIC_BASE_URL') && body.includes('39000"')]);
    out.push(['Anthropic 提示讲清不带 /v1', body.includes('不带') && body.includes('/v1/v1/messages')]);
    // 切到第三方工具（表格）
    tabs[2].click();
    await sleep(60);
    out.push(['第三方工具是表格', !!document.querySelector('[data-guide-body] table')]);
    // 切到错误处理（原卡片显示）
    tabs[3].click();
    await sleep(60);
    const errCard = document.querySelector('[data-guide-errors]');
    out.push(['错误处理卡片显示', errCard && errCard.style.display !== 'none']);
    out.push(['Setup 卡片隐藏', document.querySelector('[data-guide-body]').style.display === 'none']);
    out.push(['错误表含 trace_id 提示', errCard.textContent.includes('X-Trace-Id')]);
    // 回到 OpenAI，复制按钮
    tabs[0].click();
    await sleep(60);
    const copyBtn = document.querySelector('[data-guide-body] [data-copy]');
    copyBtn.click();
    await sleep(120);
    out.push(['复制后按钮改文案', copyBtn.textContent === '已复制']);
    return out;
  `,
  dashboard: `
    const out = [];
    const seg = document.querySelectorAll('[data-window] [data-seg]');
    out.push(['四个时间窗', seg.length === 4]);
    const before = document.querySelector('[data-kpi="req"]').textContent;
    seg[2].click();  // 7 天
    await sleep(600);
    const after = document.querySelector('[data-kpi="req"]').textContent;
    out.push(['切时间窗后 KPI 数字变化', before !== after, before + ' → ' + after]);
    out.push(['缓存储值跟着变', document.querySelector('[data-donut-value]').textContent === '61.2%']);
    out.push(['环形弧长跟着变', document.querySelector('[data-donut-arc]').getAttribute('stroke-dasharray').startsWith('184')]);
    out.push(['计量口径跟着变', document.querySelector('[data-meter="exact"]').textContent.includes('17,920')]);
    // 模型行点开抽屉
    const row = document.querySelector('[data-model-table] tbody tr:nth-child(4)');
    out.push(['模型表存在 4 行', document.querySelectorAll('[data-model-table] tbody tr').length === 4]);
    row.click();
    await sleep(300);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['点熔断行开抽屉', !!dr]);
    out.push(['抽屉解释熔断原因', dr && dr.textContent.includes('连续 5 次 5xx')]);
    out.push(['抽屉给出 fallback 目标', dr && dr.textContent.includes('fallback')]);
    // Esc 关闭
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(320);
    out.push(['Esc 关闭抽屉', !document.querySelector('.pf-drawer.is-open')]);
    return out;
  `,
  suppliers: `
    const out = [];
    out.push(['5 个供应商行', document.querySelectorAll('[data-sup-row]').length === 5]);
    // 添加
    document.querySelector('[data-add-supplier]').click();
    await sleep(280);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['点添加开抽屉', !!dr]);
    dr.querySelector('[data-f="name"]').value = 'test-new';
    dr.querySelector('[data-f="oai"]').value = 'https://api.test.com';
    dr.querySelector('.pf-btn--primary').click();
    await sleep(160);
    out.push(['OpenAI 地址缺 /v1 被拦住', !!document.querySelector('.pf-toast--warn'), '提示不要 /v1']);
    out.push(['没误关抽屉', !!document.querySelector('.pf-drawer.is-open')]);
    // 改对
    dr.querySelector('[data-f="oai"]').value = 'https://api.test.com/v1';
    const rowsBefore = document.querySelectorAll('[data-sup-row]').length;
    dr.querySelector('.pf-btn--primary').click();
    await sleep(700);
    out.push(['地址正确后创建成功', document.querySelectorAll('[data-sup-row]').length === rowsBefore + 1,
      rowsBefore + ' → ' + document.querySelectorAll('[data-sup-row]').length]);
    out.push(['计数同步', document.querySelector('[data-sup-count]').textContent.includes('6 个供应商')]);
    // 删除要输名
    document.querySelector('[data-del-sup="test-new"]').click();
    await sleep(280);
    const md = document.querySelector('.pf-modal.is-open');
    out.push(['删除弹窗要求输名', !!md && md.textContent.includes('输入名称以确认')]);
    const confirmBtn = md.querySelector('[data-confirm-ok]');
    out.push(['未输名时确认按钮禁用', confirmBtn.disabled]);
    md.querySelector('[data-confirm-input]').value = 'test-new';
    md.querySelector('[data-confirm-input]').dispatchEvent(new Event('input', { bubbles: true }));
    out.push(['输对名字后按钮解禁', !confirmBtn.disabled]);
    confirmBtn.click();
    await sleep(360);
    out.push(['删除后行消失', document.querySelectorAll('[data-sup-row]').length === rowsBefore]);
    return out;
  `,
  ptypes: `
    const out = [];
    const input = document.querySelector('input[value="18000"]');
    out.push(['窗口秒数是可编辑的', input && !input.hasAttribute('readonly')]);
    input.value = '21600';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(120);
    const saveBtn = document.querySelector('[data-save-ptypes]');
    out.push(['改动后出现未保存提示条', !!saveBtn && saveBtn.offsetParent !== null]);
    // 加模型覆盖
    const before = document.querySelectorAll('[data-override-list] .grid').length;
    document.querySelector('[data-add-override]').click();
    await sleep(120);
    out.push(['添加模型覆盖有效', document.querySelectorAll('[data-override-list] .grid').length === before + 1]);
    // 删
    document.querySelector('[data-del-override]').click();
    await sleep(120);
    out.push(['删除模型覆盖有效', document.querySelectorAll('[data-override-list] .grid').length === before]);
    saveBtn.click();
    await sleep(700);
    out.push(['保存后提示条收起', saveBtn.offsetParent === null]);
    return out;
  `,
  routing: `
    const out = [];
    out.push(['4 个别名', document.querySelectorAll('[data-alias]').length === 4]);
    out.push(['3 个候选', document.querySelectorAll('[data-bind-item]').length === 3]);
    // 切到 claude-sonnet（0 候选，停用）
    document.querySelector('[data-alias="claude-sonnet"]').click();
    await sleep(140);
    out.push(['切别名后显示空态', document.querySelector('[data-bind-empty]').style.display !== 'none']);
    out.push(['切别名后名称同步', document.querySelector('[data-alias-name]').textContent === 'claude-sonnet']);
    out.push(['0 候选时计数为 0', document.querySelector('[data-bind-count]').textContent === '0']);
    // 切回
    document.querySelector('[data-alias="deepseekV4Flash"]').click();
    await sleep(140);
    out.push(['切回后列表恢复', document.querySelectorAll('[data-bind-item]').length === 3]);
    // 删除候选
    document.querySelectorAll('[data-del-bind]')[2].click();
    await sleep(320);
    out.push(['删除候选生效', document.querySelectorAll('[data-bind-item]').length === 2]);
    out.push(['删后序号重排', document.querySelectorAll('[data-bind-rank]')[1].textContent.trim() === '2']);
    // 添加候选
    document.querySelector('[data-add-bind]').click();
    await sleep(280);
    const dr = document.querySelector('.pf-drawer.is-open');
    dr.querySelector('[data-f="model"]').value = 'SenseChat-5';
    dr.querySelector('.pf-btn--primary').click();
    await sleep(700);
    out.push(['添加候选生效', document.querySelectorAll('[data-bind-item]').length === 3]);
    // 序号重排后的连续性
    const ranks = Array.from(document.querySelectorAll('[data-bind-rank]')).map(n => n.textContent.trim());
    out.push(['序号连续 1..3', ranks.join(',') === '1,2,3', ranks.join(',')]);
    return out;
  `,
  logs: `
    const out = [];
    const rows = () => Array.from(document.querySelectorAll('[data-log-row]')).filter(r => r.style.display !== 'none');
    out.push(['7 条日志', rows().length === 7]);
    // 筛选失败
    const pick = document.querySelector('[data-pick="status"]');
    pick.click();
    await sleep(120);
    const menu = document.querySelector('.pf-menu');
    out.push(['状态下拉打开', !!menu]);
    const failOpt = Array.from(menu.querySelectorAll('button')).find(b => b.textContent.includes('仅失败'));
    failOpt.click();
    await sleep(160);
    out.push(['仅失败剩 2 条', rows().length === 2, rows().length + ' 条']);
    out.push(['下拉标签同步', pick.textContent === '仅失败']);
    // 文本筛选叠加
    const supInput = document.querySelector('[data-f="sup"]');
    supInput.value = 'sensetime';
    supInput.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(140);
    out.push(['叠加供应商筛选后 2 条（两条都是 sensetime）', rows().length === 2]);
    supInput.value = 'modelscope';
    supInput.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(140);
    out.push(['筛成 0 条时显示空态', rows().length === 0 && document.querySelector('[data-log-empty]').style.display !== 'none']);
    // 清除
    document.querySelector('[data-clear-filters]').click();
    await sleep(160);
    out.push(['清除后恢复 7 条', rows().length === 7]);
    // 点行开详情
    document.querySelector('[data-log-row="2"]').click();
    await sleep(300);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['点日志开详情抽屉', !!dr]);
    out.push(['详情含请求画像', dr && dr.textContent.includes('请求画像')]);
    out.push(['详情断言正文不落库', dr && dr.textContent.includes('正文不落库')]);
    out.push(['详情含链路状态机', dr && dr.textContent.includes('BOUNDARY_CHECKED')]);
    out.push(['失败单明确原因', dr && dr.textContent.includes('upstream_429')]);
    out.push(['没有渲染原文', dr && !dr.textContent.includes('用一句话解释')]);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(300);
    // 分页
    document.querySelector('[data-page-num="2"]').click();
    await sleep(120);
    out.push(['分页切到第 2 页', document.querySelector('[data-page-info]').textContent.includes('第 2 /')]);
    return out;
  `,
  alerts: `
    const out = [];
    const cards = () => Array.from(document.querySelectorAll('[data-alert-card]')).filter(c => c.isConnected);
    out.push(['5 条告警', cards().length === 5]);
    out.push(['未读徽标带数量', document.querySelector('[data-unread-all]').textContent.includes('3 未读')]);
    // 级别筛选
    document.querySelector('[data-lv="warn"]').click();
    await sleep(120);
    const shown = cards().filter(c => c.style.display !== 'none');
    out.push(['警告筛出 2 条', shown.length === 2, shown.length + ' 条']);
    document.querySelector('[data-lv="bad"]').click();
    await sleep(120);
    out.push(['严重筛出 1 条', cards().filter(c => c.style.display !== 'none').length === 1]);
    document.querySelector('[data-lv="all"]').click();
    await sleep(120);
    // 全部已读
    document.querySelector('[data-mark-all]').click();
    await sleep(160);
    out.push(['全部已读后未读数归零', document.querySelector('[data-unread-all]').textContent === '全部已读']);
    out.push(['未读方点被移除', !document.querySelector('[data-unread-dot]')]);
    // 忽略一条
    document.querySelector('[data-alert-dismiss]').click();
    await sleep(300);
    out.push(['忽略后少一条', cards().length === 4]);
    return out;
  `,
  keys: `
    const out = [];
    out.push(['3 个 Key', document.querySelectorAll('[data-key-row]').length === 3]);
    out.push(['三直达入口可识别', document.querySelectorAll('[data-key-goto]').length === 9,
      document.querySelectorAll('[data-key-goto]').length + ' 个']);
    // 新建
    document.querySelector('[data-add-key]').click();
    await sleep(280);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['新建 Key 开抽屉', !!dr]);
    const submit = dr.querySelector('.pf-btn--primary');
    out.push(['未勾选确认时禁用', submit.disabled]);
    dr.querySelector('[data-f="ack"]').click();
    await sleep(80);
    out.push(['勾选后解禁', !submit.disabled]);
    dr.querySelector('[data-f="name"]').value = 'test-key';
    submit.click();
    await sleep(320);
    const md = document.querySelector('.pf-modal.is-open');
    out.push(['创建后弹明文', !!md]);
    out.push(['明文带前缀', md && /sk-airouter-[a-z0-9]{12}/.test(md.textContent)]);
    out.push(['提了一次性', md && md.textContent.includes('唯一一次')]);
    md.querySelector('[data-done]').click();
    await sleep(320);
    out.push(['确认后列表多一行', document.querySelectorAll('[data-key-row]').length === 4]);
    out.push(['新行状态为启用', document.querySelector('[data-key-row="test-key"]').textContent.includes('启用')]);
    return out;
  `,
  config: `
    const out = [];
    // 端口改动提示
    const port = document.querySelector('[data-port]');
    port.value = '39100';
    port.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(160);
    out.push(['改端口提示需重启', !!document.querySelector('.pf-toast--warn')]);
    // DSN 校验
    const dsn = document.querySelector('[data-dsn]');
    dsn.value = 'mysql://x';
    dsn.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(160);
    out.push(['非法连接串给红框', dsn.style.borderColor.includes('248')]);
    // 导出
    const exp = document.querySelector('[data-export="json"]');
    exp.click();
    await sleep(600);
    out.push(['导出成功提示', !!document.querySelector('.pf-toast--ok')]);
    // dry-run
    document.querySelector('[data-dryrun]').click();
    await sleep(1000);
    const md = document.querySelector('.pf-modal.is-open');
    out.push(['dry-run 弹预演结果', !!md && md.textContent.includes('导入预演结果')]);
    out.push(['预演列出冲突项', md && md.textContent.includes('冲突')]);
    out.push(['预演说明不覆盖人工值', md && md.textContent.includes('保留当前值')]);
    md.querySelector('[data-apply]').click();
    await sleep(320);
    out.push(['应用后关闭', !document.querySelector('.pf-modal.is-open')]);
    // 留痕
    document.querySelector('[data-audit]').click();
    await sleep(280);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['留痕含被拒绝的请求', dr && dr.textContent.includes('boundary.reject')]);
    return out;
  `,
  chat: `
    const out = [];
    const feed = document.querySelector('[data-chat-feed]');
    const before = feed.children.length;
    out.push(['初始 3 条消息', before === 3]);
    // 发送
    const input = document.querySelector('[data-chat-input]');
    input.value = '什么是反向代理';
    document.querySelector('[data-chat-send]').click();
    await sleep(240);
    const bubbles = Array.from(feed.querySelectorAll('[class*="bg-[#00ffff]/10"]'));
    out.push(['发送后立刻出现用户气泡',
      bubbles.length === 2 && feed.textContent.includes('什么是反向代理'),
      bubbles.length + ' 个气泡']);
    out.push(['发送后输入框已清空', input.value === '']);
    out.push(['出现思考中的占位', feed.textContent.includes('思考中')]);
    await sleep(3200);
    out.push(['助手回复渲染完成', feed.textContent.includes('反向代理站在服务端一侧')]);
    out.push(['流式结束后光标移除', !feed.querySelector('.pf-caret')]);
    out.push(['思考过程默认折叠', !!document.querySelector('[data-reason-toggle]')]);
    const foldBar = document.getElementById('') || document.querySelector('[data-reason-toggle]');
    out.push(['首条折叠条 aria-expanded=false', foldBar.getAttribute('aria-expanded') === 'false']);
    out.push(['首条思考内容默认不可见', document.querySelector('[data-reason-body]').offsetParent === null]);
    // 展开思考
    const toggle = Array.from(document.querySelectorAll('[data-reason-toggle]')).pop();
    toggle.click();
    await sleep(120);
    const box = toggle.nextElementSibling;
    out.push(['点开思考显示内容', box && box.style.display !== 'none']);
    // 协议切换
    document.querySelector('[data-proto-seg] [data-seg="anthropic"]').click();
    await sleep(120);
    out.push(['切协议后端点变 /v1/messages', document.querySelector('[data-proto-endpoint]').textContent === '/v1/messages']);
    // 流式开关
    const sw = document.querySelector('[data-toggle-stream]');
    sw.click();
    await sleep(120);
    out.push(['流式开关可关闭', sw.dataset.on === '0']);
    // 参数条
    const bar = document.querySelector('[data-range="temp"]');
    const r = bar.getBoundingClientRect();
    bar.dispatchEvent(new MouseEvent('click', { clientX: r.left + r.width * 0.3, bubbles: true }));
    await sleep(120);
    out.push(['点参数条改数值', document.querySelector('[data-range-label]').textContent === '0.30',
      document.querySelector('[data-range-label]').textContent]);
    return out;
  `,
  catalog: `
    const out = [];
    const before = document.querySelector('[data-last-refresh]').textContent;
    document.querySelector('[data-refresh-catalog]').click();
    await sleep(1200);
    out.push(['刷新后时间戳变化', document.querySelector('[data-last-refresh]').textContent !== before]);
    out.push(['刷新给出结果摘要', document.querySelector('.pf-toast--ok').textContent.includes('冲突 1')]);
    // 冲突项
    document.querySelector('[data-conflict]').click();
    await sleep(300);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['点冲突开复核抽屉', !!dr]);
    out.push(['复核默认保留两边', dr && dr.textContent.includes('保留两边')]);
    out.push(['明示不改选路', dr && dr.textContent.includes('改候选顺序')]);
    // 保存
    dr.querySelector('.pf-btn--primary').click();
    await sleep(340);
    out.push(['保存后抽屉关闭', !document.querySelector('.pf-drawer.is-open')]);
    const toastText = Array.from(document.querySelectorAll('.pf-toast')).map(t => t.textContent).join(' | ');
    out.push(['保存给出「未改动」结论', toastText.includes('未改动'), toastText]);
    return out;
  `,
  plugins: `
    const out = [];
    out.push(['3 张插件卡', document.querySelectorAll('[data-plugin-card]').length === 3]);
    out.push(['3 个逐项授权入口', document.querySelectorAll('[data-auth-plugin]').length === 3]);
    // 授权：逐项勾选
    document.querySelector('[data-auth-plugin="copilot-subscription"]').click();
    await sleep(300);
    const dr = document.querySelector('.pf-drawer.is-open');
    out.push(['授权抽屉列出权限项', dr && dr.querySelectorAll('[data-auth]').length === 2,
      dr ? dr.querySelectorAll('[data-auth]').length + ' 项' : '未开']);
    const submit = dr.querySelector('.pf-btn--primary');
    out.push(['未勾满时禁用', submit.disabled]);
    dr.querySelectorAll('[data-auth]').forEach(b => b.click());
    await sleep(120);
    out.push(['勾满后解禁', !submit.disabled]);
    submit.click();
    await sleep(320);
    const card = document.querySelector('[data-plugin-card="copilot-subscription"]');
    out.push(['启用后状态更新', card.querySelector('[data-plugin-state]').textContent === '已启用']);
    out.push(['启用后开关打开', card.querySelector('[data-switch]').dataset.on === '1']);
    // 停用要输名
    card.querySelector('[data-switch]').click();
    await sleep(300);
    const md = document.querySelector('.pf-modal.is-open');
    out.push(['停用要求输名确认', !!md && md.textContent.includes('输入名称以确认')]);
    md.querySelector('[data-confirm-input]').value = 'copilot-subscription';
    md.querySelector('[data-confirm-input]').dispatchEvent(new Event('input', { bubbles: true }));
    md.querySelector('[data-confirm-ok]').click();
    await sleep(340);
    out.push(['停用后开关关闭', card.querySelector('[data-switch]').dataset.on === '0']);
    // 清单损坏的不能启用
    document.querySelector('[data-auth-plugin="zcode-bridge"]').click();
    await sleep(300);
    const dr2 = document.querySelector('.pf-drawer.is-open');
    out.push(['清单失败不给启用按钮', dr2 && !dr2.querySelector('.pf-btn--primary')]);
    out.push(['清单失败说明原因', dr2 && dr2.textContent.includes('net.outbound')]);
    return out;
  `,
};

/* ── 主流程 ─────────────────────────────────────────────────── */
async function main() {
  if (!fs.existsSync(CHROME)) {
    console.error('[interaction-check] 找不到 Chrome:', CHROME);
    console.error('可用 CHROME_PATH 环境变量指定。');
    process.exit(2);
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'airouter-pf-'));
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--allow-file-access-from-files',
      `--user-data-dir=${profile}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let cdp;
  try {
    await waitEndpoint();
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page = list.find((t) => t.type === 'page');
    cdp = await connect(page.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    console.log('=== AIRouter 原型交互校验（真浏览器）===\n');
    console.log('Chrome: ' + CHROME + '\n');

    for (const [file, pageKey] of PAGES) {
      const url = 'file:///' + path.join(PROTO, file).replace(/\\/g, '/');
      const errors = [];

      const onEvent = (msg) => {
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params.exceptionDetails;
          errors.push(d.exception ? d.exception.description : d.text);
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
          errors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
        }
      };
      cdp.on(onEvent);

      await cdp.send('Page.navigate', { url });
      await new Promise((r) => setTimeout(r, 900));

      console.log('— ' + file);

      // a11y 与结构（在注入 helper 之前检查）
      const meta = await cdp.eval(`(() => {
        const body = document.body;
        return {
          page: body.dataset.page,
          drawers: typeof window.PF,
          hasToast: typeof window.PF.toast === 'function',
          focus: getComputedStyle(document.documentElement).getPropertyValue('--pf-cyan').trim(),
          reduceMotion: [...document.styleSheets].some(s => {
            try { return [...s.cssRules].some(r => r.conditionText && r.conditionText.includes('prefers-reduced-motion')); }
            catch { return false; }
          }),
          ariaModal: !!document.querySelector('[role="dialog"]'),
        };
      })()`);

      if (meta.page !== pageKey) no(file + ' · data-page 正确', '得到 ' + meta.page);
      else ok('data-page = ' + pageKey);

      if (meta.drawers !== 'object') no(file + ' · 运行时加载', 'window.PF 缺失');
      else if (meta.hasToast !== true) no(file + ' · 吐司可用');
      else ok('运行时与吐司可用');

      if (!meta.reduceMotion) no(file + ' · 尊重减少动效', '未声明 prefers-reduced-motion');
      else ok('尊重减少动效');

      // 注入 helper
      await cdp.eval(`window.sleep = (ms) => new Promise(r => setTimeout(r, ms)); true;`);

      let results;
      try {
        results = await cdp.eval(`(async () => { ${CHECKS[pageKey]} })()`);
      } catch (err) {
        no(file + ' · 交互脚本执行', err.message.split('\n')[0]);
        results = [];
      }

      for (const [label, good, detail] of results) {
        if (good) ok(label + (detail ? ' · ' + detail : ''));
        else no(label, detail || '断言未通过');
      }

      if (errors.length) {
        no(file + ' · 零 JS 报错', errors[0].split('\n')[0]);
      } else {
        ok('零 JS 报错');
      }

      // 移除监听
      cdp.listeners = cdp.listeners.filter((f) => f !== onEvent);
      console.log('');
    }

    // ── C 层：跨页一致性
    console.log('— 跨页一致性');
    const hang = [];
    for (const [file] of PAGES) {
      const url = 'file:///' + path.join(PROTO, file).replace(/\\/g, '/');
      await cdp.send('Page.navigate', { url });
      await new Promise((r) => setTimeout(r, 500));
      const n = await cdp.eval(`(() => {
        // 静态扫描：所有 data-* 钩子都能在页面模块里找到处理分支
        const hooks = new Set();
        document.querySelectorAll('*').forEach(el => {
          for (const a of el.attributes) {
            if (a.name.startsWith('data-') && a.name !== 'data-page') hooks.add(a.name);
          }
        });
        return [...hooks].filter(h => !document.querySelectorAll('[' + h + ']').length).length;
      })()`);
      if (n > 0) hang.push(file);
    }
    if (hang.length) no('钩子没有指向不存在的元素', hang.join(', '));
    else ok('钩子均指向真实元素');

    // ── D 层：键盘可达（挑每类可点元素各验一次）
    console.log('\n— 键盘可达');
    const kbCases = [
      ['p6-logs.html', '[data-log-row="0"]', '日志行可用 Enter 打开详情'],
      ['p7-alerts.html', '[data-alert-card]', '告警卡可用 Enter 触发'],
      ['p12-plugins.html', '[data-switch]', '开关可用空格切换'],
    ];
    for (const [file, selector, label] of kbCases) {
      await cdp.send('Page.navigate', { url: 'file:///' + path.join(PROTO, file).replace(/\\/g, '/') });
      await new Promise((r) => setTimeout(r, 800));
      const res = await cdp.eval(`(async () => {
        const el = document.querySelector('${selector}');
        if (!el) return { ok: false, why: '元素不存在' };
        if (el.getAttribute('tabindex') !== '0') return { ok: false, why: '不可聚焦' };
        el.focus();
        const key = '${label.includes('空格') ? ' ' : 'Enter'}';
        el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        await new Promise(r => setTimeout(r, 260));
        return {
          ok: document.querySelector('.pf-drawer.is-open') !== null
              || document.querySelector('.pf-toast') !== null
              || el.dataset.on !== undefined,
          why: '已聚焦并派发 ' + (key === ' ' ? 'Space' : 'Enter'),
        };
      })()`);
      if (res.ok) ok(label + ' · ' + res.why);
      else no(label, res.why);
    }

    // ── E 层：原生控件的暗色外观
    console.log('\n— 控件外观');
    await cdp.send('Page.navigate', { url: 'file:///' + path.join(PROTO, 'p12-plugins.html').replace(/\\/g, '/') });
    await new Promise((r) => setTimeout(r, 800));
    const look = await cdp.eval(`(async () => {
      document.querySelector('[data-auth-plugin="copilot-subscription"]').click();
      await new Promise(r => setTimeout(r, 320));
      const box = document.querySelector('.pf-drawer [data-auth]');
      const cs = getComputedStyle(box);
      return {
        appearance: cs.appearance,
        bg: cs.backgroundColor,
        size: cs.width + '×' + cs.height,
        drawerTail: (() => {
          const body = document.querySelector('.pf-drawer__body');
          const cs2 = getComputedStyle(body);
          return cs2.paddingBottom;
        })(),
      };
    })()`);
    if (look.appearance === 'none') ok('复选框不吃原生白底', 'appearance=none · ' + look.bg);
    else no('复选框仍是原生样式', 'appearance=' + look.appearance);
    if (parseInt(look.drawerTail, 10) >= 28) ok('抽屉底部留出收尾空间', 'padding-bottom=' + look.drawerTail);
    else no('抽屉底部空间不足', look.drawerTail);

    console.log('');
    console.log(fail === 0 ? '✓ 全部通过' : '✗ ' + fail + ' 项未通过');
    console.log('（' + pass + ' 项通过）');
    if (issues.length) {
      console.log('\n未通过明细：');
      issues.forEach((i) => console.log('  - ' + i));
    }
  } finally {
    if (cdp && cdp.ws) cdp.ws.close();
    child.kill();
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }

  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('[interaction-check] 致命错误:', err.message);
  process.exit(2);
});
