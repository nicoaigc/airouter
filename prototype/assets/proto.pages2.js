/* ═══════════════════════════════════════════════════════════════
   AIRouter 原型 · 页面交互 P6 ~ P12
   ═══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const { q, qa, on, toast, drawer, modal, confirmByName, copy, segment } = window.PF;
  const fmt = window.PF.fmt;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  /* ═══════════════════════════════════════════════════════════
     P6 · 请求日志
     ═══════════════════════════════════════════════════════════ */
  const CODE_CLS = {
    200: 'bg-green-500/10 text-green-400 border-green-500/20',
    429: 'bg-yellow-500/10 text-yellow-400 border-yellow-500/20',
    503: 'bg-red-500/10 text-red-400 border-red-500/20',
    500: 'bg-red-500/10 text-red-400 border-red-500/20',
  };

  function logDrawer(tr) {
    const tds = qa('td', tr);
    const t = tds[0].textContent.trim();
    const sup = tds[1].textContent.replace(/\s+/g, ' ').trim();
    const model = tds[2].textContent.replace(/\s+/g, ' ').trim();
    const alias = tds[3].textContent.trim();
    const codeText = tds[4].textContent.trim();
    const code = parseInt(codeText, 10) || 0;
    const tokIn = tds[5].textContent.trim();
    const cache = tds[6].textContent.trim();
    const tokOut = tds[7].textContent.trim();
    const ms = tds[8].textContent.trim();
    const stream = tds[9].textContent.trim();
    const ok = code === 200;
    const trace = 'tr_' + hash(sup + t + model);

    const conclusion = ok
      ? '正常返回。'
      : code === 429
      ? '上游窗口配额耗尽（upstream_429）。网关按规则快速失败，客户端应退避重试。'
      : code === 503
      ? '所有候选都失败或该模型已熔断（upstream_5xx）。这是熔断前的最后一次失败。'
      : '网关自身异常，与上游无关。';

    drawer({
      title: '请求详情',
      sub: t + ' · ' + sup + ' · ' + model,
      body:
        '<div class="pf-field"><span class="pf-label">结论</span>' +
        '<div style="display:flex;align-items:center;gap:10px">' +
        '<span class="text-xs px-2 py-0.5 rounded-full border font-medium font-mono ' +
        (CODE_CLS[code] || '') + '">' + code + '</span>' +
        '<span class="text-xs text-[#8888aa] font-mono">' + trace + '</span></div>' +
        '<p class="pf-hint" style="margin-top:8px">' + conclusion + '</p></div>' +

        '<div class="pf-field"><span class="pf-label">指标</span>' +
        '<div class="pf-row"><span class="pf-row__k">供应商</span><span class="pf-row__v">' + esc(sup) + '</span></div>' +
        '<div class="pf-row"><span class="pf-row__k">实际模型</span><span class="pf-row__v">' + esc(model) + '</span></div>' +
        '<div class="pf-row"><span class="pf-row__k">请求别名</span><span class="pf-row__v">' + esc(alias) + '</span></div>' +
        '<div class="pf-row"><span class="pf-row__k">输入 / 缓存 / 输出</span><span class="pf-row__v">' + tokIn + ' / ' + cache + ' / ' + tokOut + '</span></div>' +
        '<div class="pf-row"><span class="pf-row__k">延迟</span><span class="pf-row__v">' + ms + '</span></div>' +
        '<div class="pf-row"><span class="pf-row__k">流式</span><span class="pf-row__v">' + (stream === 'P' ? '是' : '否') + '</span></div></div>' +

        '<div class="pf-field"><span class="pf-label">请求画像 · 正文不落库</span>' +
        '<div class="pf-code">消息条数   4（system 1 / user 2 / assistant 1）\n角色序列   system → user → assistant → user\n文本体积   约 1.2 KB\n工具定义   无\n图片       无\n最大 token  2048</div>' +
        '<p class="pf-hint">画像只记整数与枚举，上限 512 B。没有任何接口能在这里取回原文。</p></div>' +

        '<div class="pf-field"><span class="pf-label">链路</span>' +
        '<div class="pf-code">BOUNDARY_CHECKED   Host 与自定义头通过\nALIAS_RESOLVED     ' + esc(alias) + ' → 候选已定\nUPSTREAM_CALLED    ' + esc(sup) + '\n' +
        (ok
          ? 'STREAM_FINISHED    用量已记账（精确值）'
          : 'UPSTREAM_FAILED    ' + (code === 429 ? 'upstream_429' : 'upstream_5xx') + '\nFALLBACK_DECIDED   切下一候选 / 标记熔断') +
        '</div></div>' +

        '<div class="pf-field"><span class="pf-label">元数据</span>' +
        '<div class="pf-code">trace_id      ' + trace + '\nbody_stored   false\nshape_size    342 B\ncreated_at    2026-11-05 ' + t + '</div></div>' +

        '<div class="pf-field"><span class="pf-label">继续查</span>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="pf-btn pf-btn--sm" data-goto="p3-suppliers.html">该供应商</button>' +
        '<button class="pf-btn pf-btn--sm" data-goto="p5-routing.html">该别名</button>' +
        (ok ? '' : '<button class="pf-btn pf-btn--sm" data-goto="p7-alerts.html">相关告警</button>') +
        '</div></div>',

      foot:
        '<button class="pf-btn pf-btn--sm" data-copy-trace>复制 trace_id</button>' +
        '<button class="pf-btn pf-btn--sm" data-pf-close>关闭</button>',

      onOpen: (layer) => {
        const btn = layer.querySelector('[data-copy-trace]');
        if (btn) btn.addEventListener('click', () => copy(trace));
      },
    });
  }

  function hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  window.PF.definePage('logs', function () {
    const rows = qa('[data-log-row]');
    const statusPick = q('[data-pick="status"]');
    const streamPick = q('[data-pick="stream"]');
    const state = { sup: '', model: '', status: 'all', stream: 'all' };

    function apply() {
      let shown = 0;
      rows.forEach((tr) => {
        const text = tr.textContent.replace(/\s+/g, ' ');
        const hay = text.toLowerCase();
        const hitSup = !state.sup || hay.indexOf(state.sup.toLowerCase()) !== -1;
        const hitModel = !state.model || hay.indexOf(state.model.toLowerCase()) !== -1;
        const tds = qa('td', tr);
        const code = parseInt(tds[4].textContent.trim(), 10) || 0;
        const isStream = tds[9].textContent.trim() === 'P';
        const hitStatus =
          state.status === 'all' || (state.status === 'ok' ? code === 200 : code !== 200);
        const hitStream =
          state.stream === 'all' || (state.stream === 'P' ? isStream : !isStream);
        const show = hitSup && hitModel && hitStatus && hitStream;
        tr.style.display = show ? '' : 'none';
        if (show) shown += 1;
      });

      const empty = q('[data-log-empty]');
      if (empty) empty.style.display = shown === 0 ? '' : 'none';
      const info = q('[data-log-shown]');
      if (info) info.textContent = '本页显示 ' + shown + ' 条';
    }

    const supInput = q('[data-f="sup"]');
    const modelInput = q('[data-f="model"]');
    if (supInput)
      supInput.addEventListener('input', () => {
        state.sup = supInput.value.trim();
        apply();
      });
    if (modelInput)
      modelInput.addEventListener('input', () => {
        state.model = modelInput.value.trim();
        apply();
      });

    function pickMenu(anchor, kind) {
      const opts =
        kind === 'status'
          ? [{ label: '全部', v: 'all' }, { label: '仅 200', v: 'ok' }, { label: '仅失败', v: 'fail' }]
          : [{ label: '全部', v: 'all' }, { label: '仅流式', v: 'P' }, { label: '仅非流式', v: 'N' }];
      window.PF.selectMenu(anchor, opts, (o) => {
        anchor.textContent = o.label;
        anchor.style.color = o.v === 'all' ? '#8888aa' : '#00ffff';
        state[kind] = o.v;
        apply();
      });
    }

    [statusPick, streamPick].forEach((el) => {
      if (!el) return;
      el.style.cursor = 'pointer';
      el.title = '点击选择';
      el.addEventListener('click', () => pickMenu(el, el.dataset.pick));
    });

    on(document, 'click', '[data-clear-filters]', () => {
      state.sup = '';
      state.model = '';
      state.status = 'all';
      state.stream = 'all';
      if (supInput) supInput.value = '';
      if (modelInput) modelInput.value = '';
      [statusPick, streamPick].forEach((el) => {
        if (!el) return;
        el.textContent = '全部';
        el.style.color = '#8888aa';
      });
      apply();
      toast('已清除筛选条件', 'ok');
    });

    on(document, 'click', '[data-log-row]', (ev, tr) => {
      if (ev.target.closest('button')) return;
      logDrawer(tr);
    });

    on(document, 'click', '[data-refresh-logs]', (ev, el) => {
      window.PF.busy(el, 600, () => {
        const tb = q('[data-log-table] tbody');
        if (tb) {
          tb.classList.remove('pf-flash');
          void tb.offsetWidth;
          tb.classList.add('pf-flash');
        }
        toast('已刷新（原型不追加新数据）', 'ok');
      });
    });

    // 时间窗：条数与页数一起变，避免只改一处对不上
    segment(q('[data-log-window]'), 'today', (el, key) => {
      const meta = {
        today: { total: 1482, pages: 212 },
        d1: { total: 3021, pages: 432 },
        d7: { total: 18640, pages: 2663 },
      }[key];
      if (!meta) return;
      const info = q('[data-page-info]');
      if (info) info.textContent = '第 1 / ' + fmt(meta.pages) + ' 页 · 共 ' + fmt(meta.total) + ' 条';
      const head = q('[data-log-count]');
      if (head) head.textContent = '// 共 ' + fmt(meta.total) + ' 条 · 保留 30 天 · 正文不落库';
    });

    // 分页按钮
    on(document, 'click', '[data-page-num]', (ev, el) => {
      const to = Number(el.dataset.pageNum);
      qa('[data-page-num]').forEach((b) => {
        const active = Number(b.dataset.pageNum) === to;
        b.className =
          'px-2.5 py-1 rounded text-xs ' +
          (active
            ? 'bg-[#00ffff]/10 text-[#00ffff] font-medium'
            : 'text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors');
      });
      const info = q('[data-page-info]');
      if (info) {
        const total = (info.textContent.match(/共\s*([\d,]+)\s*条/) || [])[1] || '1,482';
        const pages = (info.textContent.match(/\/\s*([\d,]+)\s*页/) || [])[1] || '212';
        info.textContent = '第 ' + to + ' / ' + pages + ' 页 · 共 ' + total + ' 条';
      }
    });

    apply();
  });

  /* ═══════════════════════════════════════════════════════════
     P7 · 告警
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('alerts', function () {
    const cards = qa('[data-alert-card]');
    const lvButtons = qa('[data-lv]');

    function refreshCounts() {
      const unread = cards.filter((c) => c.dataset.unread === '1' && c.isConnected).length;
      const badge = q('[data-unread-all]');
      if (badge) badge.textContent = unread ? '全部标为已读（' + unread + ' 未读）' : '全部已读';
      return unread;
    }

    function markRead(card) {
      if (card.dataset.unread !== '1') return false;
      card.dataset.unread = '0';
      const dot = card.querySelector('[data-unread-dot]');
      if (dot) dot.remove();
      const title = card.querySelector('[data-alert-title]');
      if (title) title.style.fontWeight = '500';
      card.style.opacity = '0.72';
      return true;
    }

    lvButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const lv = btn.dataset.lv;
        lvButtons.forEach((b) => {
          const active = b === btn;
          const colorTone =
            lv === 'bad' ? 'hover:text-red-400' : lv === 'warn' ? 'hover:text-yellow-400' : lv === 'info' ? 'hover:text-blue-400' : 'hover:text-[#00ffff]';
          b.className =
            'px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] ' +
            (active ? 'bg-[#1f1f2e] text-[#e0e0e0]' : 'text-[#8888aa] ' + colorTone + ' transition-all');
        });

        let shown = 0;
        cards.forEach((c) => {
          const show = lv === 'all' || c.dataset.alertLv === lv;
          c.style.display = show ? '' : 'none';
          if (show && c.isConnected) shown += 1;
        });
        const empty = q('[data-alert-empty]');
        if (empty) empty.style.display = shown === 0 ? '' : 'none';
      });
    });

    // 点卡片跳到对应页面
    cards.forEach((card) => {
      card.style.cursor = 'pointer';
      card.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-alert-dismiss]')) return;
        markRead(card);
        refreshCounts();
        const to = card.dataset.alertTo;
        if (to) {
          toast('跳到 ' + card.dataset.alertToName, 'ok');
          setTimeout(() => (location.href = to), 420);
        }
      });
    });

    // 全部已读
    qa('[data-mark-all]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const n = cards.filter((c) => c.isConnected && markRead(c)).length;
        refreshCounts();
        toast(n ? '已把 ' + n + ' 条标为已读' : '没有未读告警', 'ok');
      })
    );

    // 单条忽略
    qa('[data-alert-dismiss]').forEach((btn) =>
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const card = btn.closest('[data-alert-card]');
        card.style.transition = 'opacity .18s, transform .18s';
        card.style.opacity = '0';
        card.style.transform = 'translateX(10px)';
        setTimeout(() => {
          card.remove();
          refreshCounts();
          toast('已忽略该告警', 'ok');
          if (!qa('[data-alert-card]').length) {
            const empty = q('[data-alert-empty]');
            if (empty) empty.style.display = '';
          }
        }, 180);
      })
    );

    refreshCounts();
  });

  /* ═══════════════════════════════════════════════════════════
     P8 · API Keys
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('keys', function () {
    on(document, 'click', '[data-add-key]', () => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:16px';
      wrap.innerHTML =
        '<div class="pf-field"><label class="pf-label">名称</label>' +
        '<input class="pf-input" data-f="name" placeholder="cli-main" />' +
        '<p class="pf-hint">按「谁在用」命名。写成 key1 / key2，三个月后你分不清哪个能删。</p></div>' +
        '<div class="pf-field"><label class="pf-label">权限范围</label>' +
        '<select class="pf-select" data-f="scope"><option>全部</option><option>chat</option><option>embeddings</option></select></div>' +
        '<label class="pf-check"><input type="checkbox" data-f="ack" />' +
        '<span class="pf-check__text"><span class="pf-check__name">我明白明文只显示一次</span>' +
        '<span class="pf-check__meta">关闭后只剩哈希与前 4 后 4 位，无法再查看</span></span></label>';

      const foot = document.createElement('div');
      foot.style.display = 'flex';
      foot.style.gap = '8px';
      foot.innerHTML =
        '<button class="pf-btn" data-pf-close>取消</button>' +
        '<button class="pf-btn pf-btn--primary" disabled>创建</button>';
      const submit = foot.querySelector('.pf-btn--primary');

      drawer({ title: '新建 API Key', sub: '// 供本机 SDK / CLI 使用', body: wrap, foot });

      wrap.querySelector('[data-f="ack"]').addEventListener('change', (ev) => {
        ev.target.closest('.pf-check').classList.toggle('is-checked', ev.target.checked);
        submit.disabled = !ev.target.checked;
      });

      submit.addEventListener('click', () => {
        const name = wrap.querySelector('[data-f="name"]').value.trim() || 'unnamed';
        const scope = wrap.querySelector('[data-f="scope"]').value;
        window.PF.closeLayer(true);
        showOnce(name, scope);
      });
    });

    function showOnce(name, scope) {
      const key =
        'sk-airouter-' +
        Math.random().toString(36).slice(2, 10) +
        Math.random().toString(36).slice(2, 6);

      modal({
        label: '新 Key 明文',
        body:
          '<div style="padding:20px;display:flex;flex-direction:column;gap:16px">' +
          '<div style="display:flex;gap:10px;align-items:flex-start">' +
          '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#facc15" stroke-width="2.5" style="margin-top:2px;flex-shrink:0"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>' +
          '<div><p class="text-xs text-[#e0e0e0] font-medium">这是唯一一次能看到明文</p>' +
          '<p class="pf-hint">关闭后库里只剩哈希与前后 4 位。</p></div></div>' +
          '<div class="pf-code" style="font-size:12px;color:#00ffff;user-select:all">' + esc(key) + '</div>' +
          '<div class="pf-row"><span class="pf-row__k">名称</span><span class="pf-row__v">' + esc(name) + '</span></div>' +
          '<div class="pf-row"><span class="pf-row__k">权限</span><span class="pf-row__v">' + esc(scope) + '</span></div>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end">' +
          '<button class="pf-btn pf-btn--sm" data-copy-key>复制</button>' +
          '<button class="pf-btn pf-btn--primary pf-btn--sm" data-done>我已保存</button></div></div>',
        onOpen: (layer) => {
          layer.querySelector('[data-copy-key]').addEventListener('click', () => copy(key));
          layer.querySelector('[data-done]').addEventListener('click', () => {
            window.PF.closeLayer();
            addKeyRow(name, scope);
            toast('已创建 ' + name, 'ok');
          });
        },
      });
    }

    function addKeyRow(name, scope) {
      const tb = q('[data-key-table] tbody');
      if (!tb) return;
      const tr = document.createElement('tr');
      tr.className = 'hover:bg-[#0d0d1a] transition-colors';
      tr.setAttribute('data-key-row', name);
      tr.innerHTML =
        '<td class="px-5 py-3.5"><p class="text-sm font-medium text-[#e0e0e0]">' + esc(name) + '</p>' +
        '<p class="text-xs text-[#555577]">创建于 2026-11-05</p></td>' +
        '<td class="px-5 py-3.5"><code class="text-xs font-mono text-[#00ffff]">sk-airouter-****' + Math.random().toString(36).slice(2, 6) + '</code></td>' +
        '<td class="px-5 py-3.5"><span class="text-xs px-2 py-0.5 rounded-full bg-green-500/10 text-green-400 border border-green-500/20 font-medium">启用</span></td>' +
        '<td class="px-5 py-3.5 text-xs text-[#8888aa] font-mono">' + esc(scope) + '</td>' +
        '<td class="px-5 py-3.5 text-right font-mono text-xs text-[#e0e0e0]">0</td>' +
        '<td class="px-5 py-3.5"><div class="flex items-center justify-end gap-1">' +
        '<button class="px-2 h-7 rounded text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/10 transition-colors" data-key-goto="logs" data-key-name="' + esc(name) + '">日志</button>' +
        '<button class="px-2 h-7 rounded text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/10 transition-colors" data-key-goto="usage" data-key-name="' + esc(name) + '">用量</button>' +
        '<button class="px-2 h-7 rounded text-xs text-[#8888aa] hover:text-[#ff00ff] hover:bg-[#ff00ff]/10 transition-colors" data-key-goto="guide" data-key-name="' + esc(name) + '">指南</button>' +
        '<button class="w-7 h-7 rounded flex items-center justify-center text-[#8888aa] hover:text-red-400 hover:bg-red-500/10 transition-colors" title="删除" data-del-key="' + esc(name) + '">' +
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg></button>' +
        '</div></td>';
      tb.appendChild(tr);
      tr.classList.add('pf-flash');
    }

    // 静态行补钩子：三直达 + 删除
    qa('[data-key-table] tbody tr').forEach((tr) => {
      const name = (tr.querySelector('p') || {}).textContent || '';
      tr.setAttribute('data-key-row', name.trim());
      const btns = qa('button', tr);
      btns.forEach((b) => {
        const label = b.textContent.trim();
        if (label === '日志') { b.dataset.keyGoto = 'logs'; b.dataset.keyName = name.trim(); }
        if (label === '用量') { b.dataset.keyGoto = 'usage'; b.dataset.keyName = name.trim(); }
        if (label === '指南') { b.dataset.keyGoto = 'guide'; b.dataset.keyName = name.trim(); }
        if (b.title === '删除') b.dataset.delKey = name.trim();
      });
    });

    on(document, 'click', '[data-key-goto]', (ev, el) => {
      const kind = el.dataset.keyGoto;
      const name = el.dataset.keyName;
      if (kind === 'guide') {
        location.href = 'p1-guide.html';
        return;
      }
      toast(kind === 'logs' ? '筛出该 Key 的请求：' + name : '切到该 Key 的用量：' + name, 'ok');
      setTimeout(() => (location.href = kind === 'logs' ? 'p6-logs.html' : 'p2-dashboard.html'), 420);
    });

    on(document, 'click', '[data-del-key]', (ev, el) => {
      const name = el.dataset.delKey;
      confirmByName({
        title: '删除 Key ' + name + '？',
        desc: '用它的客户端会立刻开始 401。如果只是暂时不用，停用更合适——停用可恢复。',
        expect: name,
        onConfirm: () => {
          const tr = qa('[data-key-row]').find((r) => r.dataset.keyRow === name);
          if (!tr) return;
          tr.style.transition = 'opacity .2s';
          tr.style.opacity = '0';
          setTimeout(() => {
            tr.remove();
            toast('已删除 ' + name, 'ok');
          }, 200);
        },
      });
    });
  });

  /* ═══════════════════════════════════════════════════════════
     P9 · 系统配置
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('config', function () {
    qa('[data-export]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const kind = btn.dataset.export;
        const payload = {
          version: '2.3',
          suppliers: ['modelscope-prod', 'sensetime-cn', 'moyi-ark', 'cursor-subscription'],
          aliases: { deepseekV4Flash: 3, sense: 1, Ling3Flash: 1, 'claude-sonnet': 0 },
          retention: { logs_days: 30, minute_agg_days: 180 },
        };
        window.PF.busy(btn, 360, () => {
          copy(
            kind === 'json'
              ? JSON.stringify(payload, null, 2)
              : 'version: "2.3"\nsuppliers: 4\naliases: 4\nretention:\n  logs_days: 30\n  minute_agg_days: 180'
          );
          toast('已复制 ' + kind.toUpperCase() + '（不含密钥明文）', 'ok');
        });
      })
    );

    on(document, 'click', '[data-dryrun]', (ev, el) => {
      window.PF.busy(el, 700, () => {
        const hint = q('[data-dryrun-hint]');
        if (hint) {
          hint.textContent = '新增 2 · 冲突 1 · 跳过 0';
          hint.style.color = '#facc15';
        }
        modal({
          label: '导入预演',
          body:
            '<div style="padding:20px;display:flex;flex-direction:column;gap:14px">' +
            '<p class="pf-drawer__title">导入预演结果</p>' +
            '<p class="pf-hint">没有写入任何数据。确认前你可以逐项看差异。</p>' +
            '<div class="pf-row"><span class="pf-row__k">新增</span><span class="pf-row__v pf-row__v--ok">2 个供应商</span></div>' +
            '<div class="pf-row"><span class="pf-row__k">冲突</span><span class="pf-row__v" style="color:#facc15">1 项 · sensetime-cn 配额上限</span></div>' +
            '<div class="pf-field"><span class="pf-label">冲突详情</span>' +
            '<div class="pf-code">sensetime-cn.quota_limit\n  当前值  5000\n  文件值  8000\n  裁决    保留当前值（不覆盖人工修改）</div></div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end">' +
            '<button class="pf-btn" data-pf-close>取消</button>' +
            '<button class="pf-btn pf-btn--primary" data-apply>应用 2 项新增</button></div></div>',
          onOpen: (layer) => {
            const btn = layer.querySelector('[data-apply]');
            if (btn)
              btn.addEventListener('click', () => {
                window.PF.closeLayer();
                toast('已应用 2 项新增；冲突项保留人工值', 'ok');
              });
          },
        });
      });
    });

    on(document, 'click', '[data-audit]', () => {
      drawer({
        title: '操作留痕',
        sub: '// 所有写操作，含被拒绝的',
        body:
          '<div class="pf-field"><span class="pf-label">最近 7 条</span>' +
          '<div class="pf-code">12:41  supplier.update        sensetime-cn 配额上限 5000\n12:12  catalog.refresh        +2 -1\n11:58  plugin.enable          cursor-subscription\n11:40  key.create             ci-pipeline\n11:12  alias.bind.reorder     deepseekV4Flash\n10:55  log.purge              12,408 条（保留 30 天）\n10:02  boundary.reject        Host 不匹配，来源 192.168.1.7</div>' +
          '<p class="pf-hint">最后一条是被本机边界挡掉的请求。这类拒绝也要留痕，否则无法判断端口是否被别的机器扫过。</p></div>',
      });
    });

    // 可编辑项：改了就提醒要重启 / 校验
    const port = q('[data-port]');
    if (port) {
      port.addEventListener('change', () => {
        if (port.value !== '39000') toast('端口改动需重启服务生效', 'warn');
      });
    }
    const dsn = q('[data-dsn]');
    if (dsn) {
      dsn.addEventListener('change', () => {
        if (!/^postgres:\/\//.test(dsn.value)) {
          toast('连接串应以 postgres:// 开头', 'warn');
          dsn.style.borderColor = '#f87171';
        } else {
          dsn.style.borderColor = '';
          toast('连接串已记录，需重启验证', 'ok');
        }
      });
    }
  });

  /* ═══════════════════════════════════════════════════════════
     P10 · 临时会话
     ═══════════════════════════════════════════════════════════ */
  const REPLIES = [
    {
      key: '正向',
      text: '正向代理站在客户端一侧：客户端把请求交给它，它代为访问目标，服务端只看到代理的地址。',
    },
    {
      key: '反向',
      text: '反向代理站在服务端一侧：客户端以为自己连的就是目标，其实中间隔着一层。你现在用的这个网关就是反向代理。',
    },
    {
      key: '区别',
      text: '真正的区别不在实现，而在「谁被藏起来」——正向代理藏客户端，反向代理藏服务端。',
    },
  ];

  /** 按关键词挑回复；挑不到就轮换。比固定轮转更像真的在对话。 */
  function pickReply(question) {
    const hit = REPLIES.find((r) => question.indexOf(r.key) !== -1);
    if (hit) return hit.text;
    return REPLIES[0].text;
  }

  window.PF.definePage('chat', function () {
    const feed = q('[data-chat-feed]');
    const input = q('[data-chat-input]');
    const sendBtn = q('[data-chat-send]');
    const initialCount = feed ? feed.children.length : 0;
    let turn = 0;
    let streaming = false;

    // 思考折叠
    on(document, 'click', '[data-reason-toggle]', (ev, el) => {
      const box = el.nextElementSibling;
      if (!box) return;
      const open = box.style.display !== 'none';
      box.style.display = open ? 'none' : '';
      el.setAttribute('aria-expanded', open ? 'false' : 'true');
      const caret = el.querySelector('svg');
      if (caret) {
        caret.style.transition = 'transform .15s';
        caret.style.transform = open ? '' : 'rotate(90deg)';
      }
    });

    function scrollBottom(smooth) {
      if (!feed) return;
      feed.scrollTo({ top: feed.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    }

    function addUser(text) {
      const row = document.createElement('div');
      row.className = 'flex justify-end';
      row.innerHTML =
        '<div class="max-w-[80%] rounded-lg bg-[#00ffff]/10 border border-[#00ffff]/20 px-4 py-3">' +
        '<p class="text-sm text-[#e0e0e0] leading-relaxed"></p></div>';
      row.querySelector('p').textContent = text;
      feed.appendChild(row);
    }

    function addPending() {
      const row = document.createElement('div');
      row.className = 'flex gap-3';
      row.innerHTML =
        '<div class="w-7 h-7 rounded-full bg-[#13131a] border border-[#1f1f2e] flex items-center justify-center flex-shrink-0 mt-1">' +
        '<span class="w-2 h-2 rounded-sm bg-[#00ffff]"></span></div>' +
        '<div class="flex-1 min-w-0"><div class="rounded-lg border border-[#1f1f2e] bg-[#0d0d1a] px-4 py-3">' +
        '<div style="display:flex;gap:5px;align-items:center"><span class="w-1.5 h-1.5 rounded-full bg-[#555577]"></span>' +
        '<span class="w-1.5 h-1.5 rounded-full bg-[#555577]"></span><span class="w-1.5 h-1.5 rounded-full bg-[#555577]"></span>' +
        '<span class="text-xs text-[#555577] ml-2">思考中…</span></div></div></div>';
      feed.appendChild(row);
      return row;
    }

    function submit() {
      if (!input || streaming) return;
      const text = input.value.trim();
      if (!text) return;

      input.value = '';
      addUser(text);
      scrollBottom(true);
      streaming = true;
      if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.classList.add('is-busy');
      }

      const t0 = performance.now();
      const body = pickReply(text);
      turn += 1;

      const pending = addPending();
      scrollBottom(true);

      setTimeout(() => {
        pending.remove();
        const ms = Math.round(performance.now() - t0);
        const row = document.createElement('div');
        row.className = 'flex gap-3';
        row.innerHTML =
          '<div class="w-7 h-7 rounded-full bg-[#13131a] border border-[#1f1f2e] flex items-center justify-center flex-shrink-0 mt-1">' +
          '<span class="w-2 h-2 rounded-sm bg-[#00ffff]"></span></div>' +
          '<div class="flex-1 min-w-0"><div class="rounded-lg border border-[#1f1f2e] bg-[#0d0d1a] overflow-hidden">' +
          '<div class="flex items-center gap-2 px-4 py-2.5 border-b border-[#1f1f2e] cursor-pointer" data-reason-toggle>' +
          '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#555577" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>' +
          '<span class="text-xs text-[#8888aa]">已完成思考 · 1.' + (2 + (turn % 5)) + 's</span></div>' +
          '<div class="px-4 py-3 text-xs text-[#555577] leading-relaxed border-b border-[#1f1f2e]" style="display:none">' +
          '先判断问题属于概念解释而非代码调试，所以给一句能记住的判据，不展开历史沿革。</div>' +
          '<div class="px-4 py-3"><p class="text-sm text-[#e0e0e0] leading-relaxed" data-stream></p></div></div>' +
          '<div class="flex items-center gap-3 mt-2 text-[10px] text-[#555577] font-mono">' +
          '<span>deepseek-v4-flash</span><span>·</span>' +
          '<span>' + fmt(1284 + turn * 97) + ' → ' + fmt(412 + turn * 21) + '</span><span>·</span>' +
          '<span data-ms>' + ms + 'ms</span><span>·</span>' +
          '<span class="text-[#00ffff]">精确</span></div></div>';
        feed.appendChild(row);

        const node = row.querySelector('[data-stream]');
        const caret = document.createElement('span');
        caret.className = 'pf-caret';
        node.appendChild(caret);

        let i = 0;
        const timer = setInterval(() => {
          i += 2;
          node.textContent = body.slice(0, i);
          node.appendChild(caret);
          scrollBottom(false);
          if (i >= body.length) {
            clearInterval(timer);
            caret.remove();
            streaming = false;
            if (sendBtn) {
              sendBtn.disabled = false;
              sendBtn.classList.remove('is-busy');
            }
            scrollBottom(true);
          }
        }, 18);
      }, 420 + Math.random() * 280);
    }

    if (sendBtn) sendBtn.addEventListener('click', submit);
    if (input) {
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          submit();
        }
      });

      // 粘贴图片：真的拦剪贴板，并给出可见的附件条
      input.addEventListener('paste', (ev) => {
        const items = (ev.clipboardData && ev.clipboardData.items) || [];
        const imgs = Array.prototype.filter.call(items, (it) => it.type.indexOf('image/') === 0);
        if (!imgs.length) return;
        ev.preventDefault();
        const file = imgs[0].getAsFile();
        const url = URL.createObjectURL(file);
        const chip = document.createElement('div');
        chip.className = 'flex items-center gap-2 px-2 py-1 rounded border border-[#00ffff]/30 bg-[#00ffff]/5';
        chip.style.cssText += 'display:inline-flex;margin-bottom:6px';
        chip.innerHTML =
          '<img alt="" style="width:24px;height:24px;object-fit:cover;border-radius:3px" />' +
          '<span class="text-[11px] text-[#8888aa] font-mono"></span>' +
          '<button class="text-[#555577] hover:text-red-400 text-xs" aria-label="移除图片">×</button>';
        chip.querySelector('img').src = url;
        chip.querySelector('span').textContent = Math.max(1, Math.round(file.size / 1024)) + ' KB';
        chip.querySelector('button').addEventListener('click', () => {
          URL.revokeObjectURL(url);
          chip.remove();
        });
        input.parentElement.insertBefore(chip, input);
        toast('已附加 1 张图片，将以多模态请求发送', 'ok');
      });
    }

    // 清空
    qa('[data-clear-chat]').forEach((btn) =>
      btn.addEventListener('click', () => {
        if (!feed) return;
        const extra = feed.children.length - initialCount;
        if (extra <= 0) {
          toast('会话已是初始状态', 'ok');
          return;
        }
        // 清空是破坏性操作，但要输入的内容不该是会话名（没有名字），改用固定词
        confirmByName({
          title: '清空当前会话？',
          desc: '只清掉这个调试台里的消息。已经产生的请求日志仍会留在日志页。',
          expect: 'clear',
          onConfirm: () => {
            Array.prototype.slice.call(feed.children, initialCount).forEach((n) => n.remove());
            turn = 0;
            toast('会话已清空', 'ok');
          },
        });
      })
    );

    // 协议切换：端点提示跟着变
    const proto = q('[data-proto-seg]');
    if (proto) {
      segment(proto, 'openai', (el, key) => {
        const ep = q('[data-proto-endpoint]');
        if (!ep) return;
        ep.textContent = key === 'openai' ? '/v1/chat/completions' : '/v1/messages';
        ep.style.color = key === 'openai' ? '#00ffff' : '#ff00ff';
      });
    }

    // 参数条：点轨道即调
    qa('[data-range]').forEach((bar) => {
      bar.style.cursor = 'pointer';
      bar.title = '点击调整';
      bar.addEventListener('click', (ev) => {
        const rect = bar.getBoundingClientRect();
        const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
        const fill = bar.firstElementChild;
        if (fill) fill.style.width = ratio * 100 + '%';
        const label = q('[data-range-label]');
        if (label) {
          label.textContent =
            bar.dataset.range === 'temp' ? ratio.toFixed(2) : String(Math.round(ratio * 4096 / 100) * 100);
        }
      });
    });

    // 流式开关
    on(document, 'click', '[data-toggle-stream]', (ev, el) => {
      const on_ = el.dataset.on === '1';
      el.dataset.on = on_ ? '0' : '1';
      el.className =
        'w-9 h-5 rounded-full relative flex items-center px-0.5 ' +
        (on_ ? 'bg-[#1f1f2e] border border-[#2a2a3e]' : 'bg-[#00ffff]/25 border border-[#00ffff]/50 justify-end');
      const knob = el.firstElementChild;
      if (knob) knob.className = 'w-3.5 h-3.5 rounded-full ' + (on_ ? 'bg-[#555577]' : 'bg-[#00ffff]');
      toast(on_ ? '已改为非流式：首字节更快，但看不到逐步输出' : '已开启流式输出', 'ok');
    });

    scrollBottom(false);
  });

  /* ═══════════════════════════════════════════════════════════
     P11 · 模型目录
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('catalog', function () {
    function refresh(btn) {
      window.PF.busy(btn, 900, () => {
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        const stamp = q('[data-last-refresh]');
        if (stamp) stamp.textContent = '上次刷新 ' + hh + ':' + mm + ' · 成功';
        const next = q('[data-next-refresh]');
        if (next) next.textContent = '下次 ' + String((now.getHours() + 6) % 24).padStart(2, '0') + ':' + mm;

        const body = q('[data-catalog-body]');
        if (body) {
          body.classList.remove('pf-flash');
          void body.offsetWidth;
          body.classList.add('pf-flash');
        }
        toast('已刷新 3 个供应商 · 新增 2 · 下线 1 · 冲突 1 需复核', 'ok');
      });
    }

    qa('[data-refresh-catalog]').forEach((btn) =>
      btn.addEventListener('click', () => refresh(btn))
    );

    // 冲突项：人工裁决，不自动覆盖
    on(document, 'click', '[data-conflict]', (ev, el) => {
      const model = el.dataset.conflict;
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:18px';
      wrap.innerHTML =
        '<div class="pf-field"><span class="pf-label">发现</span>' +
        '<div class="pf-code">modelscope-prod     →  ' + esc(model) + '\ncursor-subscription →  ' + esc(model) + '</div>' +
        '<p class="pf-hint">同一个真实模型 ID 出现在两个供应商下，可能其中一方做了转发。</p></div>' +
        '<div class="pf-field"><span class="pf-label">你的裁决</span>' +
        '<label class="pf-check is-checked"><input type="radio" name="cf" value="keep" checked />' +
        '<span class="pf-check__text"><span class="pf-check__name">保留两边（默认）</span>' +
        '<span class="pf-check__meta">不自动覆盖人工值；用量按实际调用的供应商记账</span></span></label>' +
        '<label class="pf-check" style="margin-top:8px"><input type="radio" name="cf" value="pin" />' +
        '<span class="pf-check__text"><span class="pf-check__name">只保留 modelscope-prod</span>' +
        '<span class="pf-check__meta">另一个标记为重复，从目录隐藏</span></span></label></div>' +
        '<p class="pf-hint">裁决只影响目录展示。要真的换走流量，去智能路由页改候选顺序。</p>';

      qa('input[type="radio"]', wrap).forEach((r) =>
        r.addEventListener('change', () => {
          qa('.pf-check', wrap).forEach((c) => c.classList.remove('is-checked'));
          r.closest('.pf-check').classList.add('is-checked');
        })
      );

      const foot = document.createElement('div');
      foot.style.display = 'flex';
      foot.style.gap = '8px';
      foot.innerHTML =
        '<button class="pf-btn" data-pf-close>取消</button><button class="pf-btn pf-btn--primary">保存裁决</button>';

      drawer({ title: '冲突复核', sub: model + ' · 出现在两个供应商下', body: wrap, foot });
      foot.querySelector('.pf-btn--primary').addEventListener('click', () => {
        window.PF.closeLayer();
        toast('裁决已保存；目录与选路均未改动', 'ok');
      });
    });

    // 点模型行：看它被谁绑定
    qa('[data-catalog-body] tbody tr').forEach((tr) => {
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-conflict]')) return;
        const model = tr.querySelector('td').textContent.trim();
        drawer({
          title: model,
          sub: '// 目录条目的来源与被引用情况',
          body:
            '<div class="pf-field"><span class="pf-label">来源</span>' +
            '<div class="pf-row"><span class="pf-row__k">登记方式</span><span class="pf-row__v">' +
            (tr.textContent.indexOf('manual') !== -1 ? '人工添加' : tr.textContent.indexOf('legacy') !== -1 ? '迁移保留' : '自动发现') +
            '</span></div></div>' +
            '<div class="pf-field"><span class="pf-label">被这些别名绑定</span>' +
            '<div class="pf-code">deepseekV4Flash   优先级 1</div>' +
            '<p class="pf-hint">目录本身不参与选路；这个列表只是反查，改不动它。</p></div>' +
            '<div class="pf-field"><span class="pf-label">继续查</span>' +
            '<div style="display:flex;gap:8px"><button class="pf-btn pf-btn--sm" data-goto="p5-routing.html">候选绑定</button></div></div>',
        });
      });
    });
  });

  /* ═══════════════════════════════════════════════════════════
     P12 · 插件
     ═══════════════════════════════════════════════════════════ */
  window.PF.definePage('plugins', function () {
    function setSwitch(el, on_) {
      el.dataset.on = on_ ? '1' : '0';
      el.className =
        'w-9 h-5 rounded-full relative flex items-center px-0.5 ' +
        (on_ ? 'bg-[#00ffff]/25 border border-[#00ffff]/50 justify-end' : 'bg-[#1f1f2e] border border-[#2a2a3e]');
      const knob = el.lastElementChild;
      if (knob) knob.className = 'w-3.5 h-3.5 rounded-full ' + (on_ ? 'bg-[#00ffff]' : 'bg-[#555577]');
    }

    /** 授权抽屉：逐项勾选，未勾满禁用「启用」 */
    function auth(id) {
      const card = qa('[data-plugin-card]').find((c) => c.dataset.pluginCard === id);
      if (!card) return;

      if (card.dataset.broken === '1') {
        drawer({
          title: id,
          sub: '// 清单校验失败，不能启用',
          body:
            '<div class="pf-field"><span class="pf-label">为什么不能启用</span>' +
            '<div class="pf-code">manifest.permissions.net.outbound = undefined\n期望：{ "hosts": ["api.zcode.dev"] }</div></div>' +
            '<div class="pf-field"><span class="pf-label">处理建议</span>' +
            '<p class="pf-hint">校验失败时不提供「强制启用」。插件在网关进程内跑，权限边界只能靠清单前置声明，事后审计看不到它读过什么。</p></div>' +
            '<div class="pf-field"><span class="pf-label">它声明的路径</span>' +
            '<div class="pf-code">~/.zcode/auth.json</div></div>',
        });
        return;
      }

      const paths = qa('[data-perm="path"]', card).map((n) => n.textContent.trim());
      const hosts = qa('[data-perm="host"]', card).map((n) => n.textContent.trim());
      const items = paths
        .map((p) => ({ name: '读取本机路径', meta: p }))
        .concat(hosts.map((h) => ({ name: '出站域名', meta: h })));

      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:12px';
      wrap.innerHTML =
        '<p class="pf-hint">启用后插件将在网关进程内执行。每一项都要你亲自勾，全勾满才能启用。</p>' +
        items
          .map(
            (it, i) =>
              '<label class="pf-check"><input type="checkbox" data-auth="' + i + '" />' +
              '<span class="pf-check__text"><span class="pf-check__name">' + it.name + '</span>' +
              '<span class="pf-check__meta">' + esc(it.meta) + '</span></span></label>'
          )
          .join('') +
        '<p class="pf-hint" style="margin-top:4px">变更需重启网关生效；重启会中断正在进行的流式请求。</p>';

      const foot = document.createElement('div');
      foot.style.display = 'flex';
      foot.style.gap = '8px';
      foot.innerHTML =
        '<button class="pf-btn" data-pf-close>取消</button>' +
        '<button class="pf-btn pf-btn--primary" disabled>启用插件</button>';
      const submit = foot.querySelector('.pf-btn--primary');

      drawer({ title: '授权 · ' + id, sub: items.length + ' 项权限 · 进程内执行', body: wrap, foot });

      const boxes = qa('[data-auth]', wrap);
      function sync() {
        boxes.forEach((b) => b.closest('.pf-check').classList.toggle('is-checked', b.checked));
        submit.disabled = !boxes.every((b) => b.checked);
      }
      boxes.forEach((b) => b.addEventListener('change', sync));
      sync();

      submit.addEventListener('click', () => {
        window.PF.closeLayer();
        const state = card.querySelector('[data-plugin-state]');
        if (state) {
          state.textContent = '已启用';
          state.className = 'text-xs mt-1 text-green-400';
        }
        const sw = card.querySelector('[data-switch]');
        if (sw) setSwitch(sw, true);
        card.classList.add('pf-flash');
        toast(id + ' 已启用；重启网关后生效', 'ok');
      });
    }

    on(document, 'click', '[data-auth-plugin]', (ev, el) => auth(el.dataset.authPlugin));

    on(document, 'click', '[data-switch]', (ev, el) => {
      const card = el.closest('[data-plugin-card]');
      const id = card ? card.dataset.pluginCard : '';
      const on_ = el.dataset.on === '1';

      if (!on_) {
        auth(id);
        return;
      }

      confirmByName({
        title: '停用 ' + id + '？',
        desc: '停用后它提供的模型会立刻从可选列表消失，正在流式输出的请求会被中断。',
        expect: id,
        onConfirm: () => {
          setSwitch(el, false);
          const state = card.querySelector('[data-plugin-state]');
          if (state) {
            state.textContent = '未启用';
            state.className = 'text-xs mt-1 text-gray-400';
          }
          toast(id + ' 已停用', 'ok');
        },
      });
    });

    // 自动发现：开启前必须讲清楚读什么
    on(document, 'click', '[data-discover]', (ev, el) => {
      const on_ = el.dataset.on === '1';
      if (on_) {
        setSwitch(el, false);
        toast('已关闭自动发现', 'ok');
        return;
      }
      modal({
        label: '自动发现订阅账号',
        body:
          '<div style="padding:20px;display:flex;flex-direction:column;gap:14px">' +
          '<p class="pf-drawer__title">要读取这些位置</p>' +
          '<div class="pf-code">~/.cursor/state.vscdb\n~/.config/github-copilot/hosts.json\n~/.zcode/auth.json\n\n不读 macOS Keychain，不读系统凭据管理器</div>' +
          '<p class="pf-hint">开启后会在启动时扫描上述文件，把发现的订阅凭证登记为供应商。不会静默发起网络请求。</p>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end">' +
          '<button class="pf-btn" data-pf-close>取消</button>' +
          '<button class="pf-btn pf-btn--primary" data-ok>开启</button></div></div>',
        onOpen: (layer) => {
          const btn = layer.querySelector('[data-ok]');
          if (btn)
            btn.addEventListener('click', () => {
              window.PF.closeLayer();
              setSwitch(el, true);
              toast('已开启：下次启动时生效', 'ok');
            });
        },
      });
    });

    on(document, 'click', '[data-manifest]', () => {
      drawer({
        title: '插件清单规范',
        sub: '// 自研插件只有一个来源：本机 manifest',
        body:
          '<div class="pf-field"><span class="pf-label">最小清单</span>' +
          '<div class="pf-code">{\n  "id": "cursor-subscription",\n  "version": "0.3.1",\n  "entry": "index.js",\n  "permissions": {\n    "fs":  { "read": ["~/.cursor/state.vscdb"] },\n    "net": { "outbound": ["api.cursor.sh"] }\n  }\n}</div></div>' +
          '<div class="pf-field"><span class="pf-label">三条硬规则</span>' +
          '<div class="pf-hint">1. 路径必须显式列出，禁止通配与目录递归<br>' +
          '2. 出站域名精确匹配，不接受 <code>*</code> 后缀<br>' +
          '3. 没有 <code>net.outbound</code> 声明 → 校验直接失败，不给「强制启用」</div></div>' +
          '<div class="pf-field"><span class="pf-label">为什么这么严</span>' +
          '<p class="pf-hint">插件在网关进程内跑，拿到同样的文件系统权限。授权边界只能靠清单前置声明。</p></div>',
      });
    });
  });
})();
