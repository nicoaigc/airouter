/* ═══════════════════════════════════════════════════════════════
   AIRouter 原型 · 页面交互 P1 ~ P5

   约定：HTML 只挂「钩子属性」，文字与状态由本文件驱动。
   钩子一律 data-*，不带钩子的元素保持静态（复刻骨架不被动）。
   ═══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const { q, qa, on, toast, drawer, confirmByName, copy, segment, countTo } = window.PF;
  const fmt = window.PF.fmt;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /* ═══════════════════════════════════════════════════════════
     P1 · 使用指南 —— 四个 Tab 各自是完整的一段接入说明
     ═══════════════════════════════════════════════════════════ */
  const GUIDE = {
    openai: {
      title: 'OpenAI 兼容 // Setup',
      sub: '// 改 base URL 与 Key 两处即可',
      blocks: [
        {
          lang: 'bash',
          code:
            'export OPENAI_BASE_URL="http://127.0.0.1:39000/v1"\nexport OPENAI_API_KEY="sk-airouter-..."',
        },
        {
          lang: 'python',
          code:
            'from openai import OpenAI\n\nclient = OpenAI()  # 读上面的环境变量\nresp = client.chat.completions.create(\n    model="deepseekV4Flash",\n    messages=[{"role": "user", "content": "hello"}],\n)',
        },
      ],
      note: '// model 填别名（如 deepseekV4Flash），不要填上游真实模型 ID',
    },
    anthropic: {
      title: 'Anthropic 原生 // Setup',
      sub: '// 官方 SDK 的 base_url 不带 /v1，这是最容易配错的一处',
      blocks: [
        {
          lang: 'bash',
          code:
            'export ANTHROPIC_BASE_URL="http://127.0.0.1:39000"\nexport ANTHROPIC_AUTH_TOKEN="sk-airouter-..."',
        },
        {
          lang: 'python',
          code:
            'from anthropic import Anthropic\n\nclient = Anthropic(base_url="http://127.0.0.1:39000")\nmsg = client.messages.create(\n    model="claude-sonnet",\n    max_tokens=1024,\n    messages=[{"role": "user", "content": "hello"}],\n)',
        },
      ],
      note: '// base_url 写成 /v1 会变成 /v1/v1/messages 而 404。SDK 自己拼 /v1/messages。',
    },
    tools: {
      title: '第三方工具 // Clients',
      sub: '// 各家的配置项名字都不一样，对着填',
      rows: [
        ['Cursor', 'Settings → Models → OpenAI API Base', 'http://127.0.0.1:39000/v1'],
        ['Continue', 'config.json → models[].apiBase', 'http://127.0.0.1:39000/v1'],
        ['Cline', 'API Provider = OpenAI Compatible', 'http://127.0.0.1:39000/v1'],
        ['Cherry Studio', '提供商 → 自定义 → API 地址', 'http://127.0.0.1:39000/v1'],
        ['Claude Code', 'ANTHROPIC_BASE_URL 环境变量', 'http://127.0.0.1:39000'],
      ],
      note: '// 判据只有一条：客户端说「OpenAI 兼容」→ 带 /v1；说「Anthropic 原生」→ 不带。',
    },
  };

  function renderGuide(key) {
    const host = q('[data-guide-body]');
    const errCard = q('[data-guide-errors]');
    if (!host) return;

    const isErr = key === 'errors';
    host.style.display = isErr ? 'none' : '';
    if (errCard) errCard.style.display = isErr ? '' : 'none';
    if (isErr) return;

    const c = GUIDE[key];
    if (!c) return;

    let html =
      '<div class="mb-4"><h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">' +
      c.title +
      '</h3><p class="text-xs text-[#555577] mt-0.5">' +
      c.sub +
      '</p></div>';

    if (c.blocks) {
      html += '<div class="space-y-4">';
      c.blocks.forEach((b) => {
        html +=
          '<div class="bg-[#0a0a0f] rounded-lg border border-[#2a2a3e] overflow-hidden">' +
          '<div class="flex items-center justify-between px-4 py-2 border-b border-[#1f1f2e]">' +
          '<span class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">' + b.lang + '</span>' +
          '<button class="text-[11px] text-[#555577] hover:text-[#00ffff] transition-colors" data-copy>复制</button>' +
          '</div>' +
          '<pre class="p-4 text-xs font-mono text-[#c4c4d4] leading-relaxed overflow-x-auto">' +
          esc(b.code) +
          '</pre></div>';
      });
      html += '</div>';
    }

    if (c.rows) {
      html +=
        '<div class="overflow-x-auto"><table class="w-full"><thead><tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">' +
        ['客户端', '配置项', '填这个']
          .map((h) => '<th class="text-left px-5 py-3 font-medium">' + h + '</th>')
          .join('') +
        '</tr></thead><tbody class="divide-y divide-[#1f1f2e]">' +
        c.rows
          .map(
            (r) =>
              '<tr><td class="px-5 py-3.5 text-xs text-[#e0e0e0]">' + esc(r[0]) + '</td>' +
              '<td class="px-5 py-3.5 text-xs text-[#8888aa]">' + esc(r[1]) + '</td>' +
              '<td class="px-5 py-3.5 text-xs font-mono text-[#00ffff]">' + esc(r[2]) + '</td></tr>'
          )
          .join('') +
        '</tbody></table></div>';
    }

    html += '<p class="text-xs text-[#555577] mt-4">' + c.note + '</p>';
    host.innerHTML = html;
    host.classList.remove('pf-flash');
    void host.offsetWidth;
    host.classList.add('pf-flash');
  }

  window.PF.definePage('guide', function () {
    segment(q('[data-guide-tabs]'), 'openai', (el, key) => renderGuide(key));
    renderGuide('openai');

    on(document, 'click', '[data-copy]', (ev, el) => {
      const pre = el.closest('div').parentElement.querySelector('pre');
      if (!pre) return;
      copy(pre.textContent);
      el.textContent = '已复制';
      setTimeout(() => (el.textContent = '复制'), 1200);
    });

    qa('[data-endpoint]').forEach((el) => {
      el.style.cursor = 'pointer';
      el.title = '点击复制';
      el.addEventListener('click', () => copy(el.dataset.endpoint));
    });
  });

  /* ═══════════════════════════════════════════════════════════
     P2 · 用量分析
     ═══════════════════════════════════════════════════════════ */
  const WINDOWS = {
    today: { req: 1482, rate: 99.1, tok: 2.31, ttft: 1.24, cache: 66.1, hit: '1.53M', plain: '612K', exact: 1412, est: 38 },
    d1: { req: 3021, rate: 98.7, tok: 4.86, ttft: 1.31, cache: 63.4, hit: '3.08M', plain: '1.46M', exact: 2874, est: 62 },
    d7: { req: 18640, rate: 98.9, tok: 31.2, ttft: 1.28, cache: 61.2, hit: '19.1M', plain: '9.4M', exact: 17920, est: 341 },
    d30: { req: 74215, rate: 99.0, tok: 128.6, ttft: 1.26, cache: 59.8, hit: '76.9M', plain: '38.2M', exact: 71540, est: 1208 },
  };

  // 24 小时采样：与页面上的折线路径同源，方便悬浮读数对得上
  const TREND = {
    labels: ['00', '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22'],
    req: [38, 46, 56, 70, 88, 104, 116, 122, 128, 132, 136, 138, 140, 136, 130, 118, 100, 78, 58],
    cache: [128, 130, 133, 136, 140, 144, 148, 151, 154, 156, 158, 159, 160, 160, 156, 150, 142, 132, 120],
  };

  window.PF.definePage('dashboard', function () {
    function apply(key) {
      const d = WINDOWS[key];
      if (!d) return;

      countTo(q('[data-kpi="req"]'), WINDOWS.today.req, d.req);
      const rate = q('[data-kpi="rate"]');
      if (rate) rate.textContent = d.rate + '%';
      const tok = q('[data-kpi="tok"]');
      if (tok) tok.textContent = d.tok.toFixed(2);
      const ttft = q('[data-kpi="ttft"]');
      if (ttft) ttft.textContent = d.ttft.toFixed(2);

      const bar = q('[data-rate-bar]');
      if (bar) bar.style.width = d.rate + '%';

      const val = q('[data-donut-value]');
      if (val) val.textContent = d.cache + '%';

      const arc = q('[data-donut-arc]');
      const arc2 = q('[data-donut-arc2]');
      const C = 301.6;
      const len = (C * d.cache) / 100;
      if (arc) arc.setAttribute('stroke-dasharray', len.toFixed(1) + ' ' + C);
      if (arc2) {
        arc2.setAttribute('stroke-dasharray', (C - len).toFixed(1) + ' ' + C);
        arc2.setAttribute('stroke-dashoffset', (-len).toFixed(1));
      }

      const hit = q('[data-cache-hit]');
      if (hit) hit.textContent = d.hit;
      const plain = q('[data-cache-plain]');
      if (plain) plain.textContent = d.plain;

      const ex = q('[data-meter="exact"]');
      if (ex) ex.textContent = '精确值 ' + fmt(d.exact);
      const es = q('[data-meter="est"]');
      if (es) es.textContent = '估算 ' + d.est;
    }

    segment(q('[data-window]'), 'today', (el, key) => apply(key));
    apply('today');

    // 趋势图悬浮读数
    if (q('[data-trend-chart]')) {
      window.PF.chartTip(q('[data-trend-chart]'), [
        { label: '请求', points: TREND.req, labels: TREND.labels, format: (v) => v + ' 次' },
        { label: '缓存命中', points: TREND.cache, labels: TREND.labels, format: (v) => v + ' 次' },
      ]);
    }

    // 模型状态行：从行内文本取数，避免为每行写一堆 data-*
    const table = q('[data-model-table]');
    if (table) {
      qa('tbody tr', table).forEach((tr) => {
        tr.style.cursor = 'pointer';
        tr.addEventListener('click', () => {
          const tds = qa('td', tr);
          const name = tds[0].textContent.trim();
          const sup = tds[1].textContent.trim();
          const stateText = tds[3].textContent.trim();
          const req = tds[4].textContent.trim();
          const okRate = tds[5].textContent.trim();
          const bad = /熔断/.test(stateText);
          const warn = /配额/.test(stateText);

          drawer({
            title: name,
            sub: '// ' + sup + ' · 最近 1 小时',
            body:
              '<div class="pf-field"><span class="pf-label">当前结论</span>' +
              '<div class="pf-row"><span class="pf-row__k">状态</span><span class="pf-row__v ' +
              (bad ? 'pf-row__v--bad' : 'pf-row__v--ok') + '">' + esc(stateText) + '</span></div>' +
              '<div class="pf-row"><span class="pf-row__k">请求数</span><span class="pf-row__v">' + esc(req) + '</span></div>' +
              '<div class="pf-row"><span class="pf-row__k">成功率</span><span class="pf-row__v">' + esc(okRate) + '</span></div></div>' +
              (bad
                ? '<div class="pf-field"><span class="pf-label">为什么熔断</span>' +
                  '<div class="pf-code">连续 5 次 5xx → 触发熔断\n最后失败 12:39:12 · HTTP 503\n冻结至 12:44:12（300 秒）\n期间请求全部 fallback 到 DeepSeek-V4-Flash</div>' +
                  '<p class="pf-hint">熔断是保护不是故障：上游确实在报错，继续打只会拖慢整体首字节。</p></div>'
                : warn
                ? '<div class="pf-field"><span class="pf-label">为什么告警</span>' +
                  '<div class="pf-code">固定窗口 18000 秒\n上限 5000 · 已用 4545 · 剩 455\n按当前速率 15:40 前后耗尽</div>' +
                  '<p class="pf-hint">还剩 9%，够撑到现在这一波跑完；下一波会开始 429。</p></div>'
                : '<div class="pf-field"><span class="pf-label">最近 3 次</span>' +
                  '<div class="pf-code">12:41:08  200  432ms\n12:39:47  200  1240ms\n12:38:58  200  398ms</div></div>') +
              '<div class="pf-field"><span class="pf-label">继续查</span>' +
              '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
              '<button class="pf-btn pf-btn--sm" data-goto="p6-logs.html">它的请求日志</button>' +
              '<button class="pf-btn pf-btn--sm" data-goto="p5-routing.html">谁在用它</button>' +
              '</div></div>',
          });
        });
      });
    }

    // 告警条：点哪条都去告警页，原型不做单条深链
    const alertList = q('[data-alert-list]');
    if (alertList) {
      qa(':scope > div', alertList).forEach((item) => {
        item.style.cursor = 'pointer';
        item.addEventListener('click', () => {
          toast('跳到告警页看完整列表', 'ok');
          setTimeout(() => (location.href = 'p7-alerts.html'), 380);
        });
      });
    }
  });

  /* ═══════════════════════════════════════════════════════════
     P3 · 供应商管理
     ═══════════════════════════════════════════════════════════ */
  function supplierDrawer(name, isNew) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:16px';
    wrap.innerHTML =
      '<div class="pf-field"><label class="pf-label">名称</label>' +
      '<input class="pf-input" data-f="name" value="' + esc(isNew ? '' : name) + '" placeholder="modelscope-prod" />' +
      '<p class="pf-hint">用来认人，不参与路由。建议写成「供应商-环境」。</p></div>' +
      '<div class="pf-field"><label class="pf-label">供应商类型</label>' +
      '<select class="pf-select" data-f="type">' +
      ['ModelScope', 'SenseTime', 'MoYi', 'Subscription']
        .map((t) => '<option>' + t + '</option>')
        .join('') +
      '</select>' +
      '<p class="pf-hint">类型决定限流按 header 读还是本地计数，见「供应商类型」页。</p></div>' +
      '<div class="pf-field"><label class="pf-label">上游 Key</label>' +
      '<input class="pf-input" data-f="key" placeholder="sk-..." />' +
      '<p class="pf-hint">' +
      (isNew ? '保存后只显示前 4 后 4 位' : '留空表示不修改；库中只有掩码与哈希') +
      '</p></div>' +
      '<div class="pf-field"><label class="pf-label">OpenAI 兼容地址</label>' +
      '<input class="pf-input" data-f="oai" placeholder="https://.../v1" />' +
      '<p class="pf-hint">末尾要带 <code style="color:#00ffff">/v1</code> —— 配错最多的一项</p></div>' +
      '<div class="pf-field"><label class="pf-label">Anthropic 原生地址</label>' +
      '<input class="pf-input" data-f="ant" placeholder="https://..." />' +
      '<p class="pf-hint">不带 <code style="color:#ff00ff">/v1</code>，SDK 自己拼 <code>/v1/messages</code></p></div>' +
      '<div class="pf-field"><label class="pf-label">窗口配额上限</label>' +
      '<input class="pf-input" data-f="quota" placeholder="留空 = 上游不提供额度" /></div>' +
      (isNew
        ? ''
        : '<label class="pf-check"><input type="checkbox" data-f="off" />' +
          '<span class="pf-check__text"><span class="pf-check__name">停用该供应商</span>' +
          '<span class="pf-check__meta">停用可恢复；删除不可撤销</span></span></label>');

    const foot = document.createElement('div');
    foot.style.display = 'flex';
    foot.style.gap = '8px';
    foot.innerHTML =
      '<button class="pf-btn" data-pf-close>取消</button>' +
      '<button class="pf-btn pf-btn--primary">' + (isNew ? '创建' : '保存') + '</button>';

    drawer({
      title: isNew ? '添加供应商' : '编辑 ' + name,
      sub: '// 双协议地址分开填，不要混用',
      body: wrap,
      foot,
    });

    const off = wrap.querySelector('[data-f="off"]');
    if (off) {
      off.addEventListener('change', () =>
        off.closest('.pf-check').classList.toggle('is-checked', off.checked)
      );
    }

    foot.querySelector('.pf-btn--primary').addEventListener('click', (ev) => {
      const field = wrap.querySelector('[data-f="name"]');
      const val = field.value.trim();
      if (!val) {
        toast('名称不能为空', 'warn');
        field.focus();
        return;
      }
      const oai = wrap.querySelector('[data-f="oai"]').value.trim();
      const ant = wrap.querySelector('[data-f="ant"]').value.trim();
      if (oai && !/\/v1$/.test(oai)) {
        toast('OpenAI 地址末尾少了 /v1，客户端会 404', 'warn');
        return;
      }
      if (ant && /\/v1$/.test(ant)) {
        toast('Anthropic 地址不该带 /v1，会变成 /v1/v1/messages', 'warn');
        return;
      }
      window.PF.busy(ev.target, 420, () => {
        window.PF.closeLayer();
        if (isNew) {
          addSupplierRow(val);
          toast('已创建 ' + val + '，去智能路由绑定它', 'ok');
        } else {
          toast('已保存 ' + val, 'ok');
          flash(name);
        }
      });
    });
  }

  function flash(name) {
    const p = qa('[data-sup-row]').find((el) => el.dataset.supRow === name);
    if (!p) return;
    const tr = p.closest('tr');
    tr.classList.remove('pf-flash');
    void tr.offsetWidth;
    tr.classList.add('pf-flash');
  }

  function addSupplierRow(name) {
    const tb = q('[data-sup-table] tbody');
    if (!tb) return;
    const tr = document.createElement('tr');
    tr.className = 'hover:bg-[#0d0d1a] transition-colors';
    tr.innerHTML =
      '<td class="px-5 py-3.5"><div class="flex items-center gap-3">' +
      '<span class="w-7 h-7 rounded-lg bg-[#1f1f2e] border border-[#2a2a3e] flex items-center justify-center text-xs font-medium text-[#e0e0e0]">' +
      esc(name.charAt(0).toUpperCase()) + '</span>' +
      '<div><p class="font-medium text-[#e0e0e0] flex items-center gap-2" data-sup-row="' + esc(name) + '">' + esc(name) + '</p>' +
      '<p class="text-xs text-[#555577] font-mono">sk-****（未填）</p></div></div></td>' +
      '<td class="px-5 py-3.5"><span class="text-xs px-2 py-0.5 rounded-full bg-green-500/10 text-green-400 border border-green-500/20 font-medium">可用</span></td>' +
      '<td class="px-5 py-3.5 text-xs"><span class="text-[#555577]">—</span></td>' +
      '<td class="px-5 py-3.5 text-xs text-[#8888aa]">0</td>' +
      '<td class="px-5 py-3.5"><div class="flex items-center justify-end gap-1">' +
      '<button class="w-7 h-7 rounded flex items-center justify-center text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/10 transition-colors" title="编辑" data-edit-sup="' + esc(name) + '">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>' +
      '<button class="w-7 h-7 rounded flex items-center justify-center text-[#8888aa] hover:text-red-400 hover:bg-red-500/10 transition-colors" title="删除" data-del-sup="' + esc(name) + '">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg></button>' +
      '</div></td>';
    tb.appendChild(tr);
    tr.classList.add('pf-flash');
    updateCount();
  }

  function updateCount() {
    const c = q('[data-sup-count]');
    if (!c) return;
    const all = qa('[data-sup-row]').length;
    const active = qa('[data-sup-row]').filter((p) => !/停用/.test(p.closest('tr').textContent)).length;
    c.textContent = '共 ' + all + ' 个供应商 · ' + active + ' 个活跃';
  }

  window.PF.definePage('suppliers', function () {
    // 静态行上的编辑 / 删除按钮没有专属属性，按所在行识别
    qa('[data-sup-row]').forEach((p) => {
      const tr = p.closest('tr');
      const name = p.dataset.supRow;
      const btns = qa('button[title]', tr);
      btns.forEach((b) => {
        if (b.title === '编辑') b.dataset.editSup = name;
        if (b.title === '删除') b.dataset.delSup = name;
      });
    });

    on(document, 'click', '[data-add-supplier]', () => supplierDrawer('', true));
    on(document, 'click', '[data-edit-sup]', (ev, el) => supplierDrawer(el.dataset.editSup, false));

    on(document, 'click', '[data-del-sup]', (ev, el) => {
      const name = el.dataset.delSup;
      confirmByName({
        title: '删除供应商 ' + name + '？',
        desc: '它的 Key、目录条目和所有别名绑定会一并失效。这一步不可撤销。',
        expect: name,
        onConfirm: () => {
          const p = qa('[data-sup-row]').find((x) => x.dataset.supRow === name);
          const tr = p && p.closest('tr');
          if (!tr) return;
          tr.style.transition = 'opacity .2s';
          tr.style.opacity = '0';
          setTimeout(() => {
            tr.remove();
            toast('已删除 ' + name, 'ok');
            updateCount();
          }, 200);
        },
      });
    });

    // 点行看它提供了什么、被谁用
    on(document, 'click', '[data-sup-row]', (ev, el) => {
      if (ev.target.closest('button')) return;
      const tr = el.closest('tr');
      const name = el.dataset.supRow;
      const tds = qa('td', tr);
      drawer({
        title: name,
        sub: '// 它提供了什么，又被谁用',
        body:
          '<div class="pf-field"><span class="pf-label">概况</span>' +
          '<div class="pf-row"><span class="pf-row__k">状态</span><span class="pf-row__v">' + esc(tds[1].textContent.trim()) + '</span></div>' +
          '<div class="pf-row"><span class="pf-row__k">配额</span><span class="pf-row__v">' + esc(tds[2].textContent.trim()) + '</span></div>' +
          '<div class="pf-row"><span class="pf-row__k">模型数</span><span class="pf-row__v">' + esc(tds[3].textContent.trim()) + '</span></div></div>' +
          '<div class="pf-field"><span class="pf-label">被这些别名使用</span>' +
          '<div class="pf-code">deepseekV4Flash   优先级 1\nLing3Flash        优先级 3</div>' +
          '<p class="pf-hint">改动会影响候选顺序。想先看效果，去智能路由页拖动试试。</p></div>' +
          '<div class="pf-field"><span class="pf-label">继续查</span>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="pf-btn pf-btn--sm" data-goto="p11-catalog.html">模型目录</button>' +
          '<button class="pf-btn pf-btn--sm" data-goto="p6-logs.html">请求日志</button>' +
          '<button class="pf-btn pf-btn--sm" data-goto="p4-provider-types.html">限流策略</button>' +
          '<button class="pf-btn pf-btn--sm" data-goto="p5-routing.html">候选绑定</button>' +
          '</div></div>',
      });
    });

    updateCount();
  });

  /* ═══════════════════════════════════════════════════════════
     P4 · 供应商类型
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('ptypes', function () {
    // 未保存提示条：改了什么必须有回执，否则会以为自动生效
    const bar = document.createElement('div');
    bar.style.cssText =
      'position:fixed;left:50%;transform:translateX(-50%);bottom:18px;z-index:55;display:none;' +
      'align-items:center;gap:12px;padding:8px 12px;border-radius:8px;' +
      'background:#13131a;border:1px solid #2a2a3e;box-shadow:0 12px 32px rgba(0,0,0,.6)';
    bar.innerHTML =
      '<span style="font-size:12px;color:#8888aa">有未保存的改动</span>' +
      '<button class="pf-btn pf-btn--sm" data-reset-ptypes>还原</button>' +
      '<button class="pf-btn pf-btn--primary pf-btn--sm" data-save-ptypes>保存策略</button>';
    document.body.appendChild(bar);

    on(document, 'input', '.pf-input, input', (ev, el) => {
      if (el.hasAttribute('readonly')) return;
      bar.style.display = 'flex';
    });

    function hide() {
      bar.style.display = 'none';
    }

    on(document, 'click', '[data-save-ptypes]', (ev, el) => {
      window.PF.busy(el, 520, () => {
        hide();
        toast('限流策略已保存（原型内仅内存生效）', 'ok');
      });
    });

    on(document, 'click', '[data-reset-ptypes]', () => {
      hide();
      toast('已还原为上次保存的值', 'ok');
    });

    // 模型覆盖：加一行 / 删一行
    on(document, 'click', '[data-add-override]', () => {
      const list = q('[data-override-list]');
      if (!list) return;
      const row = document.createElement('div');
      row.className = 'grid grid-cols-[1fr_120px_28px] gap-2 items-center';
      row.innerHTML =
        '<input class="h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0]" placeholder="模型 ID" />' +
        '<input class="h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff]" placeholder="上限" />' +
        '<button class="w-7 h-7 rounded flex items-center justify-center text-[#555577] hover:text-red-400 hover:bg-red-500/10 transition-colors" data-del-override aria-label="删除该覆盖">×</button>';
      list.insertBefore(row, list.querySelector('[data-add-override]'));
      row.querySelector('input').focus();
      bar.style.display = 'flex';
    });

    on(document, 'click', '[data-del-override]', (ev, el) => {
      const row = el.closest('.grid');
      if (!row) return;
      row.remove();
      bar.style.display = 'flex';
      toast('已移除该模型覆盖（未保存）', 'ok');
    });
  });

  /* ═══════════════════════════════════════════════════════════
     P5 · 智能路由
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('routing', function () {
    const list = q('[data-bind-list]');
    const aliasName = q('[data-alias-name]');

    /** 别名切换：高亮搬过去，右侧跟着换绑定 */
    on(document, 'click', '[data-alias]', (ev, el) => {
      qa('[data-alias]').forEach((a) => {
        a.className =
          'w-full text-left px-4 py-3 rounded-lg border transition-colors ' +
          (a === el ? 'bg-[#00ffff]/10 border-[#00ffff]/30' : 'border-transparent hover:bg-[#0d0d1a]');
      });
      const name = el.dataset.alias;
      if (aliasName) aliasName.textContent = name;

      // 从行的副标题里取候选数，重排右侧列表
      const sub = el.querySelector('p');
      const n = sub ? parseInt((sub.textContent.match(/(\d+)\s*个候选/) || [])[1] || '0', 10) : 0;
      const state = el.querySelector('span:nth-child(2)');
      const disabled = state && /停用/.test(state.textContent);

      if (!list) return;
      const rows = qa('[data-bind-item]', list);
      rows.forEach((r, i) => {
        r.style.display = disabled ? 'none' : i < n ? '' : 'none';
      });

      const counter = q('[data-bind-count]');
      if (counter) counter.textContent = disabled ? 0 : n;

      if (disabled) {
        const empty = q('[data-bind-empty]');
        if (empty) empty.style.display = 'block';
        if (list) list.style.display = 'none';
      } else {
        const empty = q('[data-bind-empty]');
        if (empty) empty.style.display = 'none';
        list.style.display = '';
      }

      list.classList.remove('pf-flash');
      void list.offsetWidth;
      list.classList.add('pf-flash');
    });

    /** 拖动排序：顺序即优先级，序号要跟着重排 */
    if (list) {
      window.PF.sortable(list, {
        onSort: () => {
          const items = qa('[data-bind-item]', list);
          items.forEach((it, i) => {
            const rank = it.querySelector('span');
            if (rank && /^\d+$/.test(rank.textContent.trim())) rank.textContent = i + 1;
          });
          const order = items
            .map((it) => {
              const ps = qa('p', it);
              return ps[0] ? ps[0].textContent.trim() : '';
            })
            .filter(Boolean);
          toast('优先级已更新 ' + order.join(' → '), 'ok');
        },
      });
    }

    /** 移除候选：删到空要明确告知后果 */
    on(document, 'click', '[data-del-bind]', (ev, el) => {
      const item = el.closest('[data-bind-item]');
      if (!item) return;
      const ps = qa('p', item);
      const label = ps[0] ? ps[0].textContent.trim() : '该候选';
      item.style.transition = 'opacity .18s';
      item.style.opacity = '0';
      setTimeout(() => {
        item.remove();
        const left = qa('[data-bind-item]', list).filter((n) => n.style.display !== 'none').length;
        const counter = q('[data-bind-count]');
        if (counter) counter.textContent = left;
        qa('[data-bind-item]', list).forEach((it, i) => {
          const rank = it.querySelector('span');
          if (rank && /^\d+$/.test(rank.textContent.trim())) rank.textContent = i + 1;
        });
        toast('已移除 ' + label, 'ok');
        if (left === 0) {
          toast('候选为空：这个别名现在会返回 404 model_not_found', 'warn');
          const empty = q('[data-bind-empty]');
          if (empty) empty.style.display = 'block';
        }
      }, 180);
    });

    /** 添加绑定 */
    on(document, 'click', '[data-add-bind]', () => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:14px';
      wrap.innerHTML =
        '<div class="pf-field"><label class="pf-label">供应商</label>' +
        '<select class="pf-select" data-f="sup">' +
        ['modelscope-prod', 'moyi-ark', 'sensetime-cn', 'cursor-subscription']
          .map((s) => '<option>' + s + '</option>')
          .join('') +
        '</select></div>' +
        '<div class="pf-field"><label class="pf-label">该供应商的真实模型 ID</label>' +
        '<input class="pf-input" data-f="model" placeholder="deepseek-v4-flash" />' +
        '<p class="pf-hint">填目录里的真实 ID。「别名」不是模型名，别填错。</p></div>';

      const foot = document.createElement('div');
      foot.style.display = 'flex';
      foot.style.gap = '8px';
      foot.innerHTML =
        '<button class="pf-btn" data-pf-close>取消</button><button class="pf-btn pf-btn--primary">添加到末尾</button>';

      drawer({
        title: '添加候选到 ' + (aliasName ? aliasName.textContent : ''),
        sub: '// 新候选追加到末尾，顺序即优先级',
        body: wrap,
        foot,
      });

      foot.querySelector('.pf-btn--primary').addEventListener('click', (ev) => {
        const model = wrap.querySelector('[data-f="model"]').value.trim();
        if (!model) {
          toast('模型 ID 不能为空', 'warn');
          return;
        }
        const sup = wrap.querySelector('[data-f="sup"]').value;
        window.PF.busy(ev.target, 380, () => {
          window.PF.closeLayer();
          const item = document.createElement('div');
          item.className = 'flex items-center gap-3 px-4 py-3 bg-[#0d0d1a] border border-[#1f1f2e] rounded-lg';
          item.setAttribute('draggable', 'true');
          item.setAttribute('data-bind-item', '');
          item.innerHTML =
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#555577" stroke-width="2" class="cursor-grab flex-shrink-0"><circle cx="9" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>' +
            '<span class="w-5 h-5 rounded bg-[#1f1f2e] flex items-center justify-center text-[10px] font-bold text-[#8888aa]" data-bind-rank>0</span>' +
            '<div class="flex-1 min-w-0"><p class="text-sm text-[#e0e0e0]">' + esc(sup) + '</p>' +
            '<p class="text-xs text-[#555577] font-mono truncate">' + esc(model) + '</p></div>' +
            '<span class="w-2 h-2 rounded-full bg-green-400 flex-shrink-0"></span>' +
            '<button class="text-[#555577] hover:text-red-400 transition-colors" data-del-bind aria-label="移除">×</button>';
          list.appendChild(item);
          const items = qa('[data-bind-item]', list);
          items.forEach((it, i) => {
            const rank = it.querySelector('span');
            if (rank && /^\d+$/.test(rank.textContent.trim())) rank.textContent = i + 1;
            it.style.display = '';
          });
          const counter = q('[data-bind-count]');
          if (counter) counter.textContent = items.length;
          const empty = q('[data-bind-empty]');
          if (empty) empty.style.display = 'none';
          item.classList.add('pf-flash');
          toast('已添加 ' + sup + ' → ' + model, 'ok');
        });
      });
    });

    /** 新建别名 */
    on(document, 'click', '[data-add-alias]', () => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:14px';
      wrap.innerHTML =
        '<div class="pf-field"><label class="pf-label">别名（客户端填这个）</label>' +
        '<input class="pf-input" data-f="alias" placeholder="my-fast-model" /></div>' +
        '<div class="pf-field"><label class="pf-label">命名须知</label>' +
        '<p class="pf-hint">别名一旦被客户端使用就不要改。改名的效果等于让所有调用方 404。</p></div>';

      const foot = document.createElement('div');
      foot.style.display = 'flex';
      foot.style.gap = '8px';
      foot.innerHTML =
        '<button class="pf-btn" data-pf-close>取消</button><button class="pf-btn pf-btn--primary">创建</button>';

      drawer({ title: '新建别名', sub: '// 创建完再绑定候选', body: wrap, foot });

      foot.querySelector('.pf-btn--primary').addEventListener('click', (ev) => {
        const name = wrap.querySelector('[data-f="alias"]').value.trim();
        if (!name) {
          toast('别名不能为空', 'warn');
          return;
        }
        const exists = qa('[data-alias]').some((a) => a.dataset.alias === name);
        if (exists) {
          toast('别名已存在', 'warn');
          return;
        }
        window.PF.busy(ev.target, 360, () => {
          window.PF.closeLayer();
          const nav = q('[data-alias-list]');
          if (!nav) return;
          const btn = document.createElement('button');
          btn.className = 'w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]';
          btn.setAttribute('data-alias', name);
          btn.innerHTML =
            '<div class="flex items-center justify-between"><span class="text-sm font-mono text-[#e0e0e0]">' +
            esc(name) +
            '</span><span class="text-[10px] px-1.5 py-0.5 rounded bg-green-500/10 text-green-400">启用</span></div>' +
            '<p class="text-xs text-[#555577] mt-1">0 个候选 · 0 个模型</p>';
          nav.appendChild(btn);
          btn.classList.add('pf-flash');
          toast('已创建 ' + name + '，别忘了加候选', 'ok');
        });
      });
    });
  });
})();
