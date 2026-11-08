/* ═══════════════════════════════════════════════════════════════
   AIRouter 原型 · 交互核心
   只做「构件」，不含业务：抽屉 / 弹窗 / 吐司 / 焦点管理 / 委托
   页面模块（proto.pages.js）通过 PF.pages 注册
   ═══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const q = (sel, root) => (root || document).querySelector(sel);
  const qa = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  /** 事件委托：一次绑定，元素增删都不需要重绑 */
  function on(root, type, selector, fn) {
    if (!root) return;
    root.addEventListener(type, function (ev) {
      const target = ev.target.closest(selector);
      if (target && root.contains(target)) fn.call(target, ev, target);
    });
  }

  const fmt = (n) => Number(n).toLocaleString('en-US');

  /* ── 焦点工具 ─────────────────────────────────────────────── */
  const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  let lastFocused = null;

  function trapFocus(container) {
    function handler(ev) {
      if (ev.key !== 'Tab') return;
      const items = qa(FOCUSABLE, container).filter((el) => el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
    container.addEventListener('keydown', handler);
    return () => container.removeEventListener('keydown', handler);
  }

  /* ── 吐司 ─────────────────────────────────────────────────── */
  function toastHost() {
    let host = q('.pf-toasts');
    if (!host) {
      host = document.createElement('div');
      host.className = 'pf-toasts';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      document.body.appendChild(host);
    }
    return host;
  }

  function toast(msg, kind) {
    const node = document.createElement('div');
    node.className = 'pf-toast' + (kind ? ' pf-toast--' + kind : '');
    node.innerHTML =
      '<span class="pf-toast__dot" aria-hidden="true"></span><p class="pf-toast__msg"></p>';
    node.querySelector('.pf-toast__msg').textContent = msg;
    toastHost().appendChild(node);
    requestAnimationFrame(() => node.classList.add('is-in'));
    setTimeout(() => {
      node.classList.remove('is-in');
      setTimeout(() => node.remove(), 220);
    }, 2600);
  }

  /* ── 遮罩 + 抽屉 / 弹窗 ───────────────────────────────────── */
  let overlay = null;
  let openLayer = null;
  let releaseTrap = null;

  function ensureOverlay() {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'pf-overlay';
      overlay.addEventListener('click', () => closeLayer());
      document.body.appendChild(overlay);
    }
    return overlay;
  }

  function closeLayer(silent) {
    if (!openLayer) return;
    const layer = openLayer;
    openLayer = null;
    layer.classList.remove('is-open');
    if (overlay) overlay.classList.remove('is-open');
    if (releaseTrap) {
      releaseTrap();
      releaseTrap = null;
    }
    document.body.style.overflow = '';
    const done = () => {
      layer.remove();
      if (overlay) overlay.style.display = 'none';
    };
    setTimeout(done, 240);
    if (layer._onClose && !silent) layer._onClose();
    if (!silent && lastFocused && lastFocused.isConnected) lastFocused.focus();
    if (!silent) lastFocused = null;
  }

  function buildLayer(kind, opts) {
    const layer = document.createElement('div');
    layer.className = kind === 'drawer' ? 'pf-drawer' : 'pf-modal';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    if (opts.label) layer.setAttribute('aria-label', opts.label);

    if (kind === 'drawer') {
      layer.innerHTML =
        '<div class="pf-drawer__head">' +
        '<div style="min-width:0"><p class="pf-drawer__title"></p><p class="pf-drawer__sub"></p></div>' +
        '<button class="pf-btn pf-btn--ghost pf-btn--sm" data-pf-close aria-label="关闭">✕</button>' +
        '</div>' +
        '<div class="pf-drawer__body"></div>' +
        '<div class="pf-drawer__foot"></div>';
      layer.querySelector('.pf-drawer__title').textContent = opts.title || '';
      const sub = layer.querySelector('.pf-drawer__sub');
      if (opts.sub) sub.textContent = opts.sub;
      else sub.remove();
      const body = layer.querySelector('.pf-drawer__body');
      if (typeof opts.body === 'string') body.innerHTML = opts.body;
      else if (opts.body) body.appendChild(opts.body);
      const foot = layer.querySelector('.pf-drawer__foot');
      if (typeof opts.foot === 'string') foot.innerHTML = opts.foot;
      else if (opts.foot) foot.appendChild(opts.foot);
    } else {
      layer.innerHTML = '<div class="pf-modal__inner"></div>';
      const inner = layer.querySelector('.pf-modal__inner');
      if (typeof opts.body === 'string') inner.innerHTML = opts.body;
      else if (opts.body) inner.appendChild(opts.body);
    }

    qa('[data-pf-close]', layer).forEach((btn) =>
      btn.addEventListener('click', () => closeLayer())
    );
    return layer;
  }

  function showLayer(kind, opts) {
    const active = document.activeElement;
    if (active && active !== document.body) lastFocused = active;
    closeLayer(true);

    const layer = buildLayer(kind, opts || {});
    layer._onClose = opts && opts.onClose;
    document.body.appendChild(layer);
    const ov = ensureOverlay();
    ov.style.display = 'block';
    // 强制重排，让过渡生效
    void layer.offsetWidth;
    requestAnimationFrame(() => {
      layer.classList.add('is-open');
      ov.classList.add('is-open');
    });
    document.body.style.overflow = 'hidden';
    openLayer = layer;
    releaseTrap = trapFocus(layer);

    const first = qa(FOCUSABLE, layer).filter((el) => el.offsetParent !== null)[0];
    if (first) setTimeout(() => first.focus(), 60);
    if (opts && opts.onOpen) opts.onOpen(layer);
    return layer;
  }

  const drawer = (opts) => showLayer('drawer', opts);
  const modal = (opts) => showLayer('modal', opts);

  /* ── 确认弹窗：输入名称才放行 ─────────────────────────────── */
  function confirmByName(cfg) {
    const wrap = document.createElement('div');
    wrap.style.padding = '20px';
    wrap.innerHTML =
      '<p class="pf-drawer__title" style="color:#f87171"></p>' +
      '<p class="pf-hint" style="margin-top:8px"></p>' +
      '<div class="pf-field" style="margin-top:16px">' +
      '<label class="pf-label">输入名称以确认</label>' +
      '<input class="pf-input" data-confirm-input autocomplete="off" />' +
      '</div>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:20px">' +
      '<button class="pf-btn" data-pf-close>取消</button>' +
      '<button class="pf-btn pf-btn--danger" data-confirm-ok disabled>确认删除</button>' +
      '</div>' +
      '<p class="pf-hint" style="margin-top:12px">// 停用才是可恢复的选项；删除不可撤销</p>';

    wrap.querySelector('.pf-drawer__title').textContent = cfg.title || '确认删除';
    wrap.querySelector('.pf-hint').textContent = cfg.desc || '';
    const input = wrap.querySelector('[data-confirm-input]');
    input.placeholder = cfg.expect;
    const ok = wrap.querySelector('[data-confirm-ok]');

    input.addEventListener('input', () => {
      ok.disabled = input.value.trim() !== cfg.expect;
    });
    ok.addEventListener('click', () => {
      closeLayer(true);
      if (cfg.onConfirm) cfg.onConfirm();
    });

    const layer = modal({ body: wrap, label: cfg.title });
    setTimeout(() => input.focus(), 80);
    return layer;
  }

  /* ── 全局快捷键 ───────────────────────────────────────────── */
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && openLayer) closeLayer();
  });

  /**
   * 开关的键盘可达：role=switch + tabindex=0 只是「能被聚焦」，
   * 还差 Space / Enter 触发。用委托统一兜住，页面不必各写一遍。
   */
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== ' ' && ev.key !== 'Enter') return;
    const el = ev.target.closest && ev.target.closest('[role="switch"][tabindex="0"]');
    if (!el) return;
    ev.preventDefault();
    el.click();
  });

  /**
   * 原生 <tr> / <div> 被当成可点区域时，键盘用户按不到。
   * 页面初始化后统一补 role/tabindex，并接住 Enter/Space。
   * 这里只处理「有 cursor:pointer 但不可聚焦」的元素，不碰真按钮。
   */
  const CLICKABLE_SELECTOR =
    '[data-log-row], [data-sup-row], [data-alert-card], [data-model-table] tbody tr, ' +
    '[data-catalog-body] tbody tr, [data-endpoint], [data-pick], [data-range]';

  function enhanceClickables() {
    qa(CLICKABLE_SELECTOR).forEach((el) => {
      if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.hasAttribute('tabindex')) return;
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'button');
      el.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          el.click();
        }
      });
    });
  }

  // 动态插入的行（新增供应商、新增绑定）也要补，用 MutationObserver 兜住
  function watchDynamic() {
    const mo = new MutationObserver(() => enhanceClickables());
    mo.observe(document.body, { childList: true, subtree: true });
  }

  /* ── 复制 ─────────────────────────────────────────────────── */
  function copy(text) {
    const done = () => toast('已复制到剪贴板', 'ok');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallback());
    } else fallback();

    function fallback() {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch (e) {
        toast('复制失败，请手动选取', 'bad');
      }
      ta.remove();
    }
  }

  /* ── 分段控件（Tab / 时间窗 / 协议） ─────────────────────── */
  /**
   * 用法：PF.segment(container, { onPick(el, key) })
   * 约定：按钮上是 data-seg="key"，激活态换代到 bg-[#1f1f2e] text-[#e0e0e0]
   */
  const ACTIVE = ['bg-[#1f1f2e]', 'text-[#e0e0e0]'];
  const IDLE = ['text-[#8888aa]'];

  function segment(container, initial, onPick) {
    if (!container) return;
    const items = qa('[data-seg]', container);
    function pick(target, silent) {
      items.forEach((el) => {
        const active = el === target;
        ACTIVE.forEach((c) => el.classList.toggle(c, active));
        IDLE.forEach((c) => el.classList.toggle(c, !active));
        el.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (!silent && onPick) onPick(target, target.dataset.seg);
    }
    on(container, 'click', '[data-seg]', (ev, el) => pick(el));
    const start = initial ? items.find((el) => el.dataset.seg === initial) : items[0];
    if (start) pick(start, true);
    return { pick: (key) => { const t = items.find((e) => e.dataset.seg === key); if (t) pick(t); } };
  }

  /* ── 下拉选择（用弹层实现，避免原生 select 破坏暗色风格） ── */
  function selectMenu(anchor, options, onPick) {
    qa('.pf-menu').forEach((m) => m.remove());
    const rect = anchor.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.className = 'pf-menu';
    menu.style.cssText =
      'position:fixed;z-index:95;min-width:' + Math.max(rect.width, 120) + 'px;' +
      'top:' + (rect.bottom + 4) + 'px;left:' + rect.left + 'px;' +
      'background:#13131a;border:1px solid #2a2a3e;border-radius:8px;padding:4px;' +
      'box-shadow:0 16px 40px rgba(0,0,0,.6);max-height:280px;overflow:auto';
    options.forEach((opt) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.style.cssText =
        'display:block;width:100%;text-align:left;padding:7px 10px;border:0;border-radius:5px;' +
        'background:transparent;color:#e0e0e0;font:inherit;font-size:12px;cursor:pointer';
      item.textContent = opt.label;
      item.addEventListener('mouseenter', () => (item.style.background = 'rgba(0,255,255,.08)'));
      item.addEventListener('mouseleave', () => (item.style.background = 'transparent'));
      item.addEventListener('click', () => {
        onPick(opt);
        menu.remove();
        document.removeEventListener('click', outside, true);
      });
      menu.appendChild(item);
    });
    document.body.appendChild(menu);

    function outside(ev) {
      if (!menu.contains(ev.target) && ev.target !== anchor) {
        menu.remove();
        document.removeEventListener('click', outside, true);
      }
    }
    setTimeout(() => document.addEventListener('click', outside, true), 0);
    return menu;
  }

  /* ── 计数器：翻页 / 选择 ──────────────────────────────────── */
  function paginate(total, size, onChange) {
    let page = 1;
    const pages = Math.max(1, Math.ceil(total / size));
    return {
      get page() { return page; },
      get pages() { return pages; },
      go(n) {
        const next = Math.min(pages, Math.max(1, n));
        if (next === page) return;
        page = next;
        onChange(page, pages);
      },
      next() { this.go(page + 1); },
      prev() { this.go(page - 1); },
    };
  }

  /* ── 拖拽排序 ─────────────────────────────────────────────── */
  function sortable(container, opts) {
    if (!container) return;
    const opt = opts || {};
    let dragEl = null;

    on(container, 'dragstart', '[draggable="true"]', (ev, el) => {
      dragEl = el;
      el.classList.add('is-dragging');
      ev.dataTransfer.effectAllowed = 'move';
      try { ev.dataTransfer.setData('text/plain', ''); } catch (e) { /* 忽略 */ }
    });

    on(container, 'dragend', '[draggable="true"]', (ev, el) => {
      el.classList.remove('is-dragging');
      qa('.is-dropzone, .is-dropzone-b', container).forEach((n) =>
        n.classList.remove('is-dropzone', 'is-dropzone-b')
      );
      dragEl = null;
    });

    on(container, 'dragover', '[draggable="true"]', (ev, el) => {
      ev.preventDefault();
      if (!dragEl || el === dragEl) return;
      const rect = el.getBoundingClientRect();
      const after = ev.clientY > rect.top + rect.height / 2;
      qa('.is-dropzone, .is-dropzone-b', container).forEach((n) =>
        n.classList.remove('is-dropzone', 'is-dropzone-b')
      );
      el.classList.add(after ? 'is-dropzone-b' : 'is-dropzone');
    });

    on(container, 'drop', '[draggable="true"]', (ev, el) => {
      ev.preventDefault();
      if (!dragEl || el === dragEl) return;
      const rect = el.getBoundingClientRect();
      const after = ev.clientY > rect.top + rect.height / 2;
      container.insertBefore(dragEl, after ? el.nextSibling : el);
      el.classList.remove('is-dropzone', 'is-dropzone-b');
      if (opt.onSort) opt.onSort(container);
    });
  }

  /* ── 数字滚动：让「切时间窗」有实际反馈 ──────────────────── */
  function countTo(node, from, to, opts) {
    if (!node) return;
    const dur = (opts && opts.duration) || 420;
    const decimals = (opts && opts.decimals) || 0;
    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      const val = from + (to - from) * eased;
      node.textContent =
        decimals > 0
          ? val.toFixed(decimals)
          : Math.round(val).toLocaleString('en-US');
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /* ── 图表悬浮提示 ─────────────────────────────────────────── */
  function chartTip(svg, series) {
    if (!svg) return;
    const tip = document.createElement('div');
    tip.className = 'pf-tip';
    document.body.appendChild(tip);

    svg.addEventListener('mousemove', (ev) => {
      const rect = svg.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
      const idx = Math.round(ratio * (series[0].points.length - 1));
      const lines = series
        .map((s) => {
          const p = s.points[idx];
          return (
            '<div><span class="pf-tip__k">' + s.label + '</span> ' +
            (s.format ? s.format(p) : p) + '</div>'
          );
        })
        .join('');
      tip.innerHTML = '<div class="pf-tip__k" style="margin-bottom:2px">' + series[0].labels[idx] + '</div>' + lines;
      tip.classList.add('is-on');
      const w = tip.offsetWidth;
      tip.style.left = Math.min(window.innerWidth - w - 12, ev.clientX + 12) + 'px';
      tip.style.top = Math.max(8, ev.clientY - 12) + 'px';
    });

    svg.addEventListener('mouseleave', () => tip.classList.remove('is-on'));
  }

  /* ── 忙碌态 ───────────────────────────────────────────────── */
  function busy(el, ms, done) {
    if (!el) return;
    const prev = el.disabled;
    el.classList.add('is-busy');
    el.disabled = true;
    setTimeout(() => {
      el.classList.remove('is-busy');
      el.disabled = prev;
      if (done) done();
    }, ms || 600);
  }

  /* ── 注册与启动 ───────────────────────────────────────────── */
  const pages = {};
  function definePage(name, factory) {
    pages[name] = factory;
  }

  document.addEventListener('DOMContentLoaded', () => {
    const name = document.body.dataset.page;
    if (name && pages[name]) {
      try {
        pages[name]();
      } catch (err) {
        console.error('[proto] 页面初始化失败:', name, err);
        toast('原型脚本异常：' + err.message, 'bad');
      }
    }

    // 页面初始化完再补键盘可达，此时钩子元素都已绑定行为
    enhanceClickables();
    watchDynamic();

    // 「重置原型状态」：右下角极轻的入口，方便评审反复演示
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.title = '刷新页面，还原到初始数据';
    reset.setAttribute('aria-label', '重置原型数据');
    reset.textContent = '↺';
    reset.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:60;width:28px;height:28px;border-radius:50%;' +
      'border:1px solid #2a2a3e;background:#13131a;color:#555577;font-size:13px;cursor:pointer;' +
      'opacity:.5;transition:opacity .2s,color .2s';
    reset.addEventListener('mouseenter', () => {
      reset.style.opacity = '1';
      reset.style.color = '#00ffff';
    });
    reset.addEventListener('mouseleave', () => {
      reset.style.opacity = '.5';
      reset.style.color = '#555577';
    });
    reset.addEventListener('click', () => location.reload());
    document.body.appendChild(reset);
  });

  window.PF = {
    q, qa, on, fmt, toast, drawer, modal, confirmByName, closeLayer,
    copy, segment, selectMenu, paginate, sortable, countTo, chartTip, busy,
    definePage,
  };
})();
