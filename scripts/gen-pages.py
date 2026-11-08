#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
多页原型生成器
口径：复用 design/clone.html 的 shell（head + 侧栏 + 顶栏样式），
      每页只替换内容区，全部沿用 demo 的 Tailwind 类名，不自行发明间距。
"""
import re, os, pathlib

BASE = pathlib.Path(__file__).resolve().parent.parent
NL = chr(10)
SRC = BASE / 'design' / 'clone.html'
OUT = BASE / 'prototype'

src = SRC.read_text(encoding='utf-8')

# ── 抽取 shell 三段 ────────────────────────────────────────────
HEAD_END = src.index('<body class="antialiased">') + len('<body class="antialiased">')
head = src[:HEAD_END]

SIDEBAR_START = src.index('  <!-- ═══════════════════════════════════════════════════\n       Sidebar')
TOPBAR_START = src.index('    <!-- Top Header -->')
sidebar = src[SIDEBAR_START:TOPBAR_START]

CONTENT_START = src.index('    <!-- Page Content -->')
CONTENT_INNER = src.index('<div class="px-6 md:px-8 py-6 space-y-6">')
content_open = src[CONTENT_START:CONTENT_INNER]
MAIN_END = src.index('    <!-- Footer -->')
footer = src[MAIN_END:src.index('  </main>')]

# 顶栏模板（复刻 demo 原样，只换标题/副标题/动作区）
TOPBAR_TPL = '''    <!-- Top Header -->
    <header class="sticky top-0 z-30 bg-[#080810]/90 backdrop-blur-md border-b border-[#1f1f2e] px-6 md:px-8 py-3">
      <div class="flex items-center justify-between">
        <div>
          <h1 class="text-lg uppercase tracking-wider text-[#e0e0e0]">{title}</h1>
          <p class="text-xs text-[#555577] mt-0.5">{subtitle}</p>
        </div>
        <div class="flex items-center gap-3">
{actions}
        </div>
      </div>
    </header>

'''

# 时间窗切换（demo 原样式）
SEG_TIME = '''          <span class="inline-flex items-center gap-1.5 text-xs text-[#8888aa]">
            <span class="pulse-live h-2 w-2 rounded-full bg-[#00ffff]"></span>
            实时
          </span>
          <div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1">
            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0] transition-all">今天</button>
            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">1 天</button>
            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">7 天</button>
          </div>'''

BTN_PRIMARY = '''          <button class="btn btn-primary inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            {label}
          </button>'''

BTN_REFRESH = '''          <button class="btn btn-primary px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">↻ 刷新</button>'''

# 时间窗（3 按钮，与 demo 一致）
SEG_TIME = '''          <span class="inline-flex items-center gap-1.5 text-xs text-[#8888aa]">
            <span class="pulse-live h-2 w-2 rounded-full bg-[#00ffff]"></span>
            实时
          </span>
          <div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1">
            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0] transition-all">今天</button>
            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">1 天</button>
            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">7 天</button>
          </div>'''

def highlight_nav(sb, target):
    """
    精确高亮当前页的侧栏项。

    做法：按 '<a href="#"' 把导航切成独立块，逐块判断「块内的导航文字」是否等于 target。
    不用正则跨 svg 匹配 —— 那会因为 svg 嵌套而错位到别的项上（上一版就踩了这个坑：
    高亮到了「临时会话」而不是「请求日志」）。
    """
    parts = sb.split('<a href="#"')
    ACTIVE_CYAN = 'flex items-center gap-3 px-3 py-2 rounded-lg bg-[#00ffff]/10 text-[#00ffff] font-medium neon-glow'
    ACTIVE_FX = 'flex items-center gap-3 px-3 py-2 rounded-lg bg-[#ff00ff]/10 text-[#ff00ff] font-medium neon-glow'
    IDLE_CYAN = 'flex items-center gap-3 px-3 py-2 rounded-lg text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/5 text-sm transition-all duration-200'
    IDLE_FX = 'flex items-center gap-3 px-3 py-2 rounded-lg text-[#8888aa] hover:text-[#ff00ff] hover:bg-[#ff00ff]/5 text-sm transition-all duration-200'

    for i in range(1, len(parts)):
        blk = parts[i]
        # 该块的导航文字：</svg> 之后、</a> 之前的裸文本
        m = re.search(r'</svg>\s*([^<]+?)\s*</a>', blk, re.S)
        if not m:
            continue
        label = m.group(1).strip()
        cls_m = re.match(r'\s+class="([^"]*)"', blk)
        if not cls_m:
            continue
        is_fx = 'ff00ff' in cls_m.group(1)
        if label == target:
            new_cls = ACTIVE_FX if is_fx else ACTIVE_CYAN
        else:
            # demo 里首页默认是高亮态，其它页要把「用量分析」还原成普通态
            new_cls = IDLE_FX if is_fx else IDLE_CYAN
        parts[i] = blk.replace(cls_m.group(0), ' class="' + new_cls + '"', 1)
    return '<a href="#"'.join(parts)


def page(title, subtitle, actions, body, extra_script='', active=''):
    topbar = TOPBAR_TPL.format(title=title, subtitle=subtitle, actions=actions)
    sb = highlight_nav(sidebar, active) if active else sidebar
    html = (head + '\n' + sb + topbar +
            '    <!-- Page Content -->\n'
            '    <div class="px-6 md:px-8 py-6 space-y-6">\n\n' +
            body + '\n\n    </div>\n\n' + footer +
            '  </main>\n\n' + extra_script + '\n</body>\n</html>\n')
    return html

# ══════════════════════════════════════════════════════════════
# 公共片段
# ══════════════════════════════════════════════════════════════
CARD_OPEN = '<div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] p-5 neon-glow">'
CARD_FLUSH = '<div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow">'

def card_header(title, sub, legend=''):
    lg = f'''
          <div class="flex items-center gap-4 text-xs">{legend}</div>''' if legend else ''
    return f'''        <div class="flex items-center justify-between px-5 py-4 border-b border-[#1f1f2e]">
          <div>
            <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">{title}</h3>
            <p class="text-xs text-[#555577] mt-0.5">{sub}</p>
          </div>{lg}
        </div>'''

def legend_dot(color, label):
    return f'<span class="flex items-center gap-1.5"><span class="w-2 h-2 rounded bg-{color}"></span>{label}</span>'

# ══════════════════════════════════════════════════════════════
# P3 供应商管理
# ══════════════════════════════════════════════════════════════
def p3():
    rows = [
        ('modelscope-prod', 'sk-ms-****8f2a', 'active', '8,900', '10,000', 5, '可用', 'green', 0),
        ('sensetime-cn', 'st-****3c71', 'active', '455', '5,000', 2, '配额告警', 'yellow', 1),
        ('moyi-ark', 'my-****9b04', 'active', '—', '—', 3, '可用', 'green', 0),
        ('cursor-subscription', '订阅凭证', 'active', '—', '—', 6, '订阅制', 'blue', 0),
        ('legacy-test', 'sk-old-****1122', 'inactive', '—', '—', 1, '停用', 'red', 0),
    ]
    trs = []
    for name, key, st, rem, lim, models, badge, bcol, cb in rows:
        dim = ' opacity-50' if st != 'active' else ''
        quota = f'<span class="text-ls-text">{rem}</span><span class="text-ls-muted"> / {lim}</span>' if rem != '—' else '<span class="text-ls-muted">—</span>'
        cbhtml = (f'<span class="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-red-500/15 text-red-400 border border-red-500/25 font-medium whitespace-nowrap">'
                  f'<span class="w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse"></span>熔断</span>') if cb else ''
        cbn = f'<p class="text-xs text-red-400 font-medium">{cb} 个模型被熔断器冻结</p>' if cb else ''
        trs.append(f'''              <tr class="hover:bg-[#0d0d1a] transition-colors{dim}">
                <td class="px-5 py-3.5">
                  <div class="flex items-center gap-3">
                    <span class="w-7 h-7 rounded-lg bg-[#1f1f2e] border border-[#2a2a3e] flex items-center justify-center text-xs font-medium text-[#e0e0e0]">{name[0].upper()}</span>
                    <div>
                      <p class="font-medium text-[#e0e0e0] flex items-center gap-2">{name}{cbhtml}</p>
                      <p class="text-xs text-[#555577] font-mono">{key}</p>
                      {cbn}
                    </div>
                  </div>
                </td>
                <td class="px-5 py-3.5"><span class="text-xs px-2 py-0.5 rounded-full bg-{bcol}-500/10 text-{bcol}-400 border border-{bcol}-500/20 font-medium">{badge}</span></td>
                <td class="px-5 py-3.5 text-xs">{quota}</td>
                <td class="px-5 py-3.5 text-xs text-[#8888aa]">{models}</td>
                <td class="px-5 py-3.5">
                  <div class="flex items-center justify-end gap-1">
                    <button class="w-7 h-7 rounded flex items-center justify-center text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/10 transition-colors" title="编辑">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                    </button>
                    <button class="w-7 h-7 rounded flex items-center justify-center text-[#8888aa] hover:text-red-400 hover:bg-red-500/10 transition-colors" title="删除">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                    </button>
                  </div>
                </td>
              </tr>''')

    body = f'''      {CARD_FLUSH}
{card_header('供应商列表 // Suppliers', '// 添加、编辑和删除 AI 供应商',
  legend_dot('green-400', '可用') + legend_dot('yellow-400', '配额告警') + legend_dot('red-400', '熔断'))}

        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">
                <th class="text-left px-5 py-3 font-medium">供应商</th>
                <th class="text-left px-5 py-3 font-medium">状态</th>
                <th class="text-left px-5 py-3 font-medium">配额</th>
                <th class="text-left px-5 py-3 font-medium">模型数</th>
                <th class="text-right px-5 py-3 font-medium">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#1f1f2e]">
{chr(10).join(trs)}
            </tbody>
          </table>
        </div>
      </div>

      <div class="mt-6 flex items-center justify-center gap-2 text-sm text-[#555577]">
        共 5 个供应商 · 4 个活跃
      </div>'''
    return page('供应商管理 // Suppliers', '// 添加、编辑和删除 AI 供应商',
                BTN_PRIMARY.format(label='添加供应商'), body, active='供应商管理')

# ══════════════════════════════════════════════════════════════
# P4 供应商类型（限流策略 + header 配置）
# ══════════════════════════════════════════════════════════════
def p4():
    headers_ms = [
        ('供应商级 · 请求上限', 'modelscope-ratelimit-requests-limit'),
        ('供应商级 · 剩余请求', 'modelscope-ratelimit-requests-remaining'),
        ('供应商级 · 重置时刻', 'modelscope-ratelimit-requests-reset'),
        ('模型级 · 请求上限', 'modelscope-ratelimit-model-requests-limit'),
        ('模型级 · 剩余请求', 'modelscope-ratelimit-model-requests-remaining'),
        ('模型级 · 重置时刻', 'modelscope-ratelimit-model-requests-reset'),
    ]
    hrows = '\n'.join(f'''                      <div>
                        <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">{lb}</label>
                        <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff] focus:outline-none focus:border-[#00ffff]" value="{val}" readonly />
                      </div>''' for lb, val in headers_ms)

    body = f'''      <div class="space-y-4">

        <!-- 策略卡片 1：header 被动式 -->
        {CARD_OPEN}
          <div class="flex items-center justify-between mb-4">
            <div>
              <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">ModelScope // Header 被动式</h3>
              <p class="text-xs text-[#555577] mt-0.5">// 不主动计数，读上游响应头拿限流信息</p>
            </div>
            <span class="text-xs px-2 py-0.5 rounded-full bg-[#00ffff]/10 text-[#00ffff] border border-[#00ffff]/20 font-medium">header_based</span>
          </div>

          <div class="rounded-lg border border-[#1f1f2e] p-4 space-y-3">
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">响应头映射 · 6 个字段</p>
            <div class="grid grid-cols-2 gap-3">
{hrows}
            </div>
          </div>
          <p class="text-xs text-[#555577] mt-3">// 上游未返回这些头时，该窗口视为「未知」，不参与配额判断</p>
        </div>

        <!-- 策略卡片 2：固定窗口 -->
        {CARD_OPEN}
          <div class="flex items-center justify-between mb-4">
            <div>
              <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">SenseTime // 固定窗口</h3>
              <p class="text-xs text-[#555577] mt-0.5">// 本地计数，按窗口秒数滚动</p>
            </div>
            <span class="text-xs px-2 py-0.5 rounded-full bg-purple-500/10 text-purple-400 border border-purple-500/20 font-medium">fixed_window</span>
          </div>

          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">窗口秒数</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff] focus:outline-none focus:border-[#00ffff]" value="18000" />
            </div>
            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">窗口内上限</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff] focus:outline-none focus:border-[#00ffff]" value="5000" />
            </div>
            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">超限行为</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff] focus:outline-none focus:border-[#00ffff]" value="exclude_from_candidates" readonly />
            </div>
          </div>

          <div class="mt-4 rounded-lg border border-[#1f1f2e] p-4">
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">按模型覆盖 · 可选</p>
            <div class="space-y-2">
              <div class="grid grid-cols-[1fr_120px_28px] gap-2 items-center">
                <input class="h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0]" value="SenseChat-Vision" readonly />
                <input class="h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff]" value="800" />
                <button class="w-7 h-7 rounded flex items-center justify-center text-[#555577] hover:text-red-400 hover:bg-red-500/10 transition-colors">×</button>
              </div>
              <button class="text-xs text-[#00ffff] hover:underline">+ 添加模型覆盖</button>
            </div>
          </div>
        </div>

        <!-- 策略卡片 3：模型目录自动刷新（v2.2 / FR-27~28） -->
        {CARD_OPEN}
          <div class="flex items-center justify-between mb-4">
            <div>
              <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">模型目录刷新 // Catalog</h3>
              <p class="text-xs text-[#555577] mt-0.5">// 只拉已通过 SSRF 校验的供应商 /v1/models</p>
            </div>
            <span class="text-xs px-2 py-0.5 rounded-full bg-green-500/10 text-green-400 border border-green-500/20 font-medium">上次 12:12 · 成功</span>
          </div>

          <div class="grid grid-cols-3 gap-3">
            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">刷新间隔</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff]" value="6 小时" />
            </div>
            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">失败保留快照</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff]" value="是" readonly />
            </div>
            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">人工项覆盖</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#00ffff]" value="否 · 只增不删" readonly />
            </div>
          </div>
          <p class="text-xs text-[#555577] mt-3">// 目录只读于选路：请求走哪些候选只由 alias_bindings 决定</p>
        </div>

      </div>'''
    return page('供应商类型 // Provider Types', '// 限流策略、响应头映射与模型目录刷新',
                BTN_PRIMARY.format(label='新建类型'), body, active='供应商类型')

# ══════════════════════════════════════════════════════════════
# P5 智能路由
# ══════════════════════════════════════════════════════════════
def p5():
    aliases = [
        ('deepseekV4Flash', 'active', 2, 3),
        ('sense', 'active', 1, 2),
        ('Ling3Flash', 'active', 1, 1),
        ('claude-sonnet', 'inactive', 0, 0),
    ]
    alist = '\n'.join(f'''          <button class="w-full text-left px-4 py-3 rounded-lg border transition-colors {'bg-[#00ffff]/10 border-[#00ffff]/30' if i==0 else 'border-transparent hover:bg-[#0d0d1a]'}">
            <div class="flex items-center justify-between">
              <span class="text-sm font-mono {'text-[#00ffff]' if i==0 else 'text-[#e0e0e0]'}">{n}</span>
              <span class="text-[10px] px-1.5 py-0.5 rounded bg-{'green' if st=='active' else 'red'}-500/10 text-{'green' if st=='active' else 'red'}-400">{'启用' if st=='active' else '停用'}</span>
            </div>
            <p class="text-xs text-[#555577] mt-1">{c} 个候选 · {m} 个模型</p>
          </button>''' for i, (n, st, c, m) in enumerate(aliases))

    binds = [
        ('modelscope-prod', 'deepseek-v4-flash', 0, 'green'),
        ('moyi-ark', 'deepseek-v3-flash', 1, 'green'),
        ('sensetime-cn', 'SenseChat-5', 2, 'yellow'),
    ]
    brows = '\n'.join(f'''              <div class="flex items-center gap-3 px-4 py-3 bg-[#0d0d1a] border border-[#1f1f2e] rounded-lg" draggable="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#555577" stroke-width="2" class="cursor-grab flex-shrink-0"><circle cx="9" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>
                <span class="w-5 h-5 rounded bg-[#1f1f2e] flex items-center justify-center text-[10px] font-bold text-[#8888aa]">{i+1}</span>
                <div class="flex-1 min-w-0">
                  <p class="text-sm text-[#e0e0e0]">{acc}</p>
                  <p class="text-xs text-[#555577] font-mono truncate">{mdl}</p>
                </div>
                <span class="w-2 h-2 rounded-full bg-{c}-400 flex-shrink-0"></span>
                <button class="text-[#555577] hover:text-red-400 transition-colors">×</button>
              </div>''' for i, (acc, mdl, _p, c) in enumerate(binds))

    body = f'''      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">

        <!-- 左：别名列表 -->
        {CARD_FLUSH}
{card_header('别名 // Aliases', '// 客户端看到的模型名')}
          <div class="p-3 space-y-1">
{alist}
          </div>
        </div>

        <!-- 右：绑定列表（可拖动排序） -->
        <div class="lg:col-span-2 bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow">
{card_header('候选绑定 // Bindings', '// 拖动排序，顺序即优先级')}
          <div class="p-5">
            <div class="flex items-center justify-between mb-4">
              <div class="flex items-center gap-2">
                <span class="text-sm font-mono text-[#00ffff]">deepseekV4Flash</span>
                <span class="text-xs text-[#555577]">→ 候选展开数</span>
                <span class="text-sm font-bold text-[#e0e0e0]">3</span>
              </div>
              <button class="text-xs text-[#00ffff] hover:underline">+ 添加绑定</button>
            </div>

            <div class="space-y-2">
{brows}
            </div>

            <div class="mt-5 pt-4 border-t border-[#1f1f2e] grid grid-cols-3 gap-4 text-xs">
              <div>
                <p class="text-[#555577] uppercase tracking-[0.15em] text-[10px] mb-1">选路策略</p>
                <p class="text-[#e0e0e0] font-mono">priority_then_round_robin</p>
              </div>
              <div>
                <p class="text-[#555577] uppercase tracking-[0.15em] text-[10px] mb-1">失败重试</p>
                <p class="text-[#e0e0e0] font-mono">next_candidate × 2</p>
              </div>
              <div>
                <p class="text-[#555577] uppercase tracking-[0.15em] text-[10px] mb-1">全失败</p>
                <p class="text-red-400 font-mono">503 all_failed</p>
              </div>
            </div>
          </div>
        </div>
      </div>'''
    return page('智能路由 // Routing', '// 别名、候选绑定与选路策略',
                BTN_PRIMARY.format(label='新建别名'), body, active='智能路由')

# ══════════════════════════════════════════════════════════════
# P6 请求日志
# ══════════════════════════════════════════════════════════════
def p6():
    logs = [
        ('12:41:08', 'modelscope-prod', 'deepseek-v4-flash', 'deepseekV4Flash', 200, '1,284', '2,048', '412', '432', 'P'),
        ('12:40:55', 'moyi-ark', 'deepseek-v3-flash', 'deepseekV4Flash', 200, '2,011', '0', '168', '618', 'P'),
        ('12:40:31', 'sensetime-cn', 'SenseChat-Vision', 'sense', 429, '856', '0', '0', '96', 'N'),
        ('12:39:47', 'modelscope-prod', 'deepseek-v4-flash', 'deepseekV4Flash', 200, '12,400', '8,192', '2,140', '1,240', 'P'),
        ('12:39:12', 'sensetime-cn', 'SenseChat-Vision', 'sense', 503, '0', '0', '0', '5,000', 'N'),
        ('12:38:58', 'modelscope-prod', 'deepseek-v4-lite', 'Ling3Flash', 200, '640', '2,048', '88', '398', 'P'),
        ('12:38:21', 'cursor-subscription', 'claude-sonnet-4', 'claude-sonnet', 200, '—', '—', '—', '890', 'P'),
    ]
    trs = []
    for t, acc, real, alias, code, tin, cache, tout, lat, st in logs:
        badge = ('bg-green-500/10 text-green-400 border border-green-500/20' if code == 200
                 else 'bg-yellow-500/10 text-yellow-400 border border-yellow-500/20' if code == 429
                 else 'bg-red-500/10 text-red-400 border border-red-500/20')
        cache_cls = 'text-green-400' if cache not in ('0', '—') else 'text-[#555577]'
        ucls = 'text-[#555577]' if tin == '—' else 'text-[#e0e0e0]'
        trs.append(f'''              <tr class="hover:bg-[#0d0d1a] transition-colors cursor-pointer">
                <td class="px-5 py-3.5 text-xs text-[#555577] font-mono">{t}</td>
                <td class="px-5 py-3.5">
                  <span class="inline-flex items-center gap-1.5 text-xs text-[#8888aa]">
                    <span class="w-4 h-4 rounded bg-[#00ffff]/10 flex items-center justify-center text-[9px] font-bold text-[#00ffff]">{acc[0].upper()}</span>
                    {acc}
                  </span>
                </td>
                <td class="px-5 py-3.5">
                  <span class="inline-flex items-center gap-1.5 text-xs text-[#e0e0e0]">
                    <span class="w-4 h-4 rounded bg-[#00ffff]/10 flex items-center justify-center text-[9px] font-bold text-[#00ffff]">{real[0].upper()}</span>
                    <span class="font-mono truncate inline-block max-w-[180px]">{real}</span>
                  </span>
                </td>
                <td class="px-5 py-3.5"><span class="font-mono text-xs text-[#555577] truncate inline-block max-w-[140px]">{alias}</span></td>
                <td class="px-5 py-3.5"><span class="text-xs px-2 py-0.5 rounded-full {badge} font-medium font-mono">{code}</span></td>
                <td class="px-5 py-3.5 text-right font-mono text-xs {ucls}">{tin}</td>
                <td class="px-5 py-3.5 text-right font-mono text-xs {cache_cls}">{cache}</td>
                <td class="px-5 py-3.5 text-right font-mono text-xs text-[#e0e0e0]">{tout}</td>
                <td class="px-5 py-3.5 text-right font-mono text-xs text-[#e0e0e0]">{lat}ms</td>
                <td class="px-5 py-3.5 text-center">
                  <span class="inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-mono {'bg-[#00ffff]/10 text-[#00ffff]' if st=='P' else 'bg-[#1f1f2e] text-[#555577]'}">{st}</span>
                </td>
              </tr>''')

    body = f'''      <!-- 筛选条：一行 flex-wrap，与 demo 的 flex 工具类一致 -->
      <div class="flex flex-wrap gap-3 mb-5 items-center">
        <div class="lg:w-96">
          <div class="flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] overflow-hidden h-9">
            <input class="flex-1 h-full px-3 bg-transparent text-xs text-[#e0e0e0] placeholder-[#555577] focus:outline-none" placeholder="供应商 / 模型" />
            <span class="px-2 text-[#555577]">/</span>
            <input class="flex-1 h-full px-3 bg-transparent text-xs text-[#e0e0e0] placeholder-[#555577] focus:outline-none" placeholder="模型" />
          </div>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-xs text-[#8888aa]">状态</span>
          <div class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#8888aa] min-w-[80px]">全部</div>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-xs text-[#8888aa]">流式</span>
          <div class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#8888aa] min-w-[80px]">全部</div>
        </div>
        <button class="h-9 inline-flex items-center gap-1.5 px-3 rounded-lg border border-[#2a2a3e] text-xs text-[#555577] hover:text-[#e0e0e0] hover:border-[#00ffff] transition-colors">
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
          清除
        </button>
      </div>

      {CARD_FLUSH}
{card_header('请求记录 // Logs', '// 共 1,482 条 · 保留 30 天 · 正文不落库',
  legend_dot('green-400', '200') + legend_dot('yellow-400', '429') + legend_dot('red-400', '5xx'))}

        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">
                <th class="text-left px-5 py-3 font-medium">时间</th>
                <th class="text-left px-5 py-3 font-medium">供应商</th>
                <th class="text-left px-5 py-3 font-medium">实际模型</th>
                <th class="text-left px-5 py-3 font-medium">路由</th>
                <th class="text-left px-5 py-3 font-medium">状态</th>
                <th class="text-right px-5 py-3 font-medium">输入</th>
                <th class="text-right px-5 py-3 font-medium">缓存命中</th>
                <th class="text-right px-5 py-3 font-medium">输出</th>
                <th class="text-right px-5 py-3 font-medium">延迟</th>
                <th class="text-center px-5 py-3 font-medium">流式</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#1f1f2e]">
{chr(10).join(trs)}
            </tbody>
          </table>
        </div>

        <div class="flex items-center justify-between px-5 py-4 border-t border-[#1f1f2e]">
          <span class="text-xs text-[#555577]">第 1 / 212 页 · 共 1,482 条</span>
          <div class="flex items-center gap-1">
            <button class="px-2.5 py-1 rounded text-xs text-[#555577] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">上一页</button>
            <button class="px-2.5 py-1 rounded text-xs bg-[#00ffff]/10 text-[#00ffff] font-medium">1</button>
            <button class="px-2.5 py-1 rounded text-xs text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">2</button>
            <button class="px-2.5 py-1 rounded text-xs text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">3</button>
            <button class="px-2.5 py-1 rounded text-xs text-[#555577] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">下一页</button>
          </div>
        </div>
      </div>'''
    return page('请求日志 // Logs', '// 查看、筛选和排查所有上游请求记录',
                SEG_TIME + '\n' + BTN_REFRESH, body, active='请求日志')

# ══════════════════════════════════════════════════════════════
# P7 告警
# ══════════════════════════════════════════════════════════════
def p7():
    alerts = [
        ('严重', 'red', 'SenseChat-Vision 已熔断', '连续 5 次 5xx，已冻结；请求自动 fallback 到 DeepSeek-V4-Flash', '2 分钟前'),
        ('警告', 'yellow', 'sensetime-cn 配额 91%', '固定窗口 5h，剩 455 次；预计 15:40 前后耗尽', '8 分钟前'),
        ('提示', 'blue', '模型目录已刷新', '新增 2 · 下线 1 · 人工项未被覆盖', '15 分钟前'),
        ('警告', 'yellow', '插件 cursor-subscription 凭据将过期', '订阅 token 剩余 3 天，请在插件管理重新授权', '1 小时前'),
        ('提示', 'blue', '日志清理完成', '按 30 天保留策略删除 12,408 条旧记录', '3 小时前'),
    ]
    items = []
    for lv, col, title, desc, t in alerts:
        items.append(f'''            <div class="flex items-start gap-3 p-3 rounded-lg bg-[#0d0d1a] border border-{col}-500/20">
              <div class="w-8 h-8 rounded bg-{col}-500/10 flex items-center justify-center flex-shrink-0 mt-0.5">
                <svg class="w-4 h-4 text-{col}-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/>
                </svg>
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-center justify-between">
                  <span class="text-sm font-medium text-[#e0e0e0]">{title}</span>
                  <span class="text-xs text-[#555577]">{t}</span>
                </div>
                <p class="text-xs text-[#8888aa] mt-1 leading-relaxed">{desc}</p>
              </div>
            </div>''')

    body = f'''      <!-- 级别筛选 -->
      <div class="flex items-center gap-2">
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">全部 5</button>
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-red-400 transition-all">严重 1</button>
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-yellow-400 transition-all">警告 2</button>
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-blue-400 transition-all">提示 2</button>
        <span class="flex-1"></span>
        <button class="text-xs text-[#00ffff] hover:underline">全部标为已读</button>
      </div>

      {CARD_OPEN}
        <div class="space-y-3">
{chr(10).join(items)}
        </div>
      </div>'''
    return page('告警 // Alerts', '// 按级别查看触发的告警事件',
                '<button class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">全部标为已读</button>', body, active='告警')

# ══════════════════════════════════════════════════════════════
# P8 API Keys
# ══════════════════════════════════════════════════════════════
def p8():
    keys = [
        ('cli-main', 'sk-airouter-a8f2...9c41', 'active', '全部', '2026-10-02', '1,204'),
        ('ci-pipeline', 'sk-airouter-3d71...ee08', 'active', 'chat', '2026-10-18', '278'),
        ('tmp-debug', 'sk-airouter-cc90...1177', 'inactive', 'chat', '2026-11-01', '0'),
    ]
    trs = []
    for n, k, st, sc, created, calls in keys:
        dim = ' opacity-50' if st != 'active' else ''
        trs.append(f'''              <tr class="hover:bg-[#0d0d1a] transition-colors{dim}">
                <td class="px-5 py-3.5">
                  <p class="text-sm font-medium text-[#e0e0e0]">{n}</p>
                  <p class="text-xs text-[#555577]">创建于 {created}</p>
                </td>
                <td class="px-5 py-3.5"><code class="text-xs font-mono text-[#00ffff]">{k}</code></td>
                <td class="px-5 py-3.5"><span class="text-xs px-2 py-0.5 rounded-full bg-{'green' if st=='active' else 'red'}-500/10 text-{'green' if st=='active' else 'red'}-400 border border-{'green' if st=='active' else 'red'}-500/20 font-medium">{'启用' if st=='active' else '停用'}</span></td>
                <td class="px-5 py-3.5 text-xs text-[#8888aa] font-mono">{sc}</td>
                <td class="px-5 py-3.5 text-right font-mono text-xs text-[#e0e0e0]">{calls}</td>
                <td class="px-5 py-3.5">
                  <div class="flex items-center justify-end gap-1">
                    <button class="px-2 h-7 rounded text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/10 transition-colors">日志</button>
                    <button class="px-2 h-7 rounded text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/10 transition-colors">用量</button>
                    <button class="px-2 h-7 rounded text-xs text-[#8888aa] hover:text-[#ff00ff] hover:bg-[#ff00ff]/10 transition-colors">指南</button>
                    <button class="w-7 h-7 rounded flex items-center justify-center text-[#8888aa] hover:text-red-400 hover:bg-red-500/10 transition-colors" title="删除">
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/></svg>
                    </button>
                  </div>
                </td>
              </tr>''')

    body = f'''      <div class="rounded-lg border border-yellow-500/20 bg-yellow-500/5 p-4 flex items-start gap-3">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#facc15" stroke-width="2.5" class="mt-0.5 flex-shrink-0"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
        <div>
          <p class="text-xs text-[#e0e0e0] font-medium">明文只在创建时显示一次</p>
          <p class="text-xs text-[#8888aa] mt-1">库中只存哈希与前 4 后 4 位；忘记后只能重新生成。</p>
        </div>
      </div>

      {CARD_FLUSH}
{card_header('客户端密钥 // API Keys', '// 供本机 SDK / CLI 使用')}
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">
                <th class="text-left px-5 py-3 font-medium">名称</th>
                <th class="text-left px-5 py-3 font-medium">密钥</th>
                <th class="text-left px-5 py-3 font-medium">状态</th>
                <th class="text-left px-5 py-3 font-medium">权限</th>
                <th class="text-right px-5 py-3 font-medium">调用</th>
                <th class="text-right px-5 py-3 font-medium">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#1f1f2e]">
{chr(10).join(trs)}
            </tbody>
          </table>
        </div>
      </div>'''
    return page('API Keys', '// 本机 SDK / CLI 使用的客户端密钥',
                BTN_PRIMARY.format(label='创建密钥'), body, active='API Keys')

# ══════════════════════════════════════════════════════════════
# P9 系统配置
# ══════════════════════════════════════════════════════════════
def p9():
    def fcard(title, sub, fields):
        rows = '\n'.join(f'''            <div>
              <label class="block text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1.5">{lb}</label>
              <input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0] focus:outline-none focus:border-[#00ffff]" value="{val}" {'readonly' if ro else ''} />
              {f'<p class="text-[11px] text-[#555577] mt-1">{hint}</p>' if hint else ''}
            </div>''' for lb, val, ro, hint in fields)
        return f'''        {CARD_OPEN}
          <div class="mb-4">
            <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">{title}</h3>
            <p class="text-xs text-[#555577] mt-0.5">{sub}</p>
          </div>
          <div class="space-y-3">
{rows}
          </div>
        </div>'''

    body = f'''      <div class="grid grid-cols-1 md:grid-cols-2 gap-6">

{fcard('本机绑定 // Local', '// 单人应用，只监听环回地址', [
    ('监听地址', '127.0.0.1', True, 'NFR-16：CI 断言不得出现 0.0.0.0'),
    ('端口', '39000', False, ''),
    ('管理面校验', 'X-AIRouter-Local + Host', True, '写操作强制自定义头'),
])}

{fcard('数据库 // Database', '// PostgreSQL + Drizzle', [
    ('连接串', 'postgres://127.0.0.1:5433/airouter', False, ''),
    ('迁移版本', '0000 · 12 张表', True, ''),
    ('库大小', '18.4 MB', True, ''),
])}

{fcard('日志与保留 // Retention', '// 正文零存储（D-14）', [
    ('请求日志保留', '30 天', False, '正文不落库，只留画像'),
    ('分钟聚合保留', '180 天', False, ''),
    ('请求画像', 'request_shape < 512 B', True, '仅整数与枚举'),
])}

{fcard('负载均衡 // Balancing', '// 选路与熔断', [
    ('默认策略', 'priority_then_round_robin', False, ''),
    ('熔断阈值', '连续 5 次 5xx', False, ''),
    ('冻结时长', '300 秒', False, ''),
])}

        <!-- 数据管理：跨两列 -->
        <div class="md:col-span-2 bg-[#13131a] rounded-lg border border-[#1f1f2e] p-5 neon-glow">
          <div class="mb-4">
            <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">数据管理 // Data</h3>
            <p class="text-xs text-[#555577] mt-0.5">// 导出配置、导入 dry-run、操作留痕</p>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div class="rounded-lg border border-[#1f1f2e] p-4">
              <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">导出</p>
              <div class="flex items-center gap-2">
                <button class="px-3 h-8 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] hover:border-[#00ffff] transition-colors">JSON</button>
                <button class="px-3 h-8 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] hover:border-[#00ffff] transition-colors">YAML</button>
                <span class="text-[11px] text-[#555577]">不含密钥明文</span>
              </div>
            </div>
            <div class="rounded-lg border border-[#1f1f2e] p-4">
              <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">导入 dry-run</p>
              <div class="flex items-center gap-2">
                <button class="px-3 h-8 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] hover:bg-[#00ffff]/25 transition-colors">选择文件并预演</button>
                <span class="text-[11px] text-[#555577]">新增 0 · 冲突 0 · 跳过 0</span>
              </div>
            </div>
          </div>

          <div class="mt-4 pt-4 border-t border-[#1f1f2e]">
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">操作留痕 · 最近 3 条</p>
            <div class="space-y-1.5 text-xs font-mono">
              <div class="flex items-center gap-3 text-[#8888aa]"><span class="text-[#555577]">12:41</span><span class="text-[#00ffff]">supplier.update</span><span class="text-[#e0e0e0]">sensetime-cn 配额上限 5000</span></div>
              <div class="flex items-center gap-3 text-[#8888aa]"><span class="text-[#555577]">12:12</span><span class="text-[#00ffff]">catalog.refresh</span><span class="text-[#e0e0e0]">+2 -1</span></div>
              <div class="flex items-center gap-3 text-[#8888aa]"><span class="text-[#555577]">11:58</span><span class="text-[#ff00ff]">plugin.enable</span><span class="text-[#e0e0e0]">cursor-subscription</span></div>
            </div>
          </div>
        </div>
      </div>'''
    return page('系统配置 // Config', '// 本机绑定、数据库、保留策略与数据管理',
                '<button class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">查看操作留痕</button>', body, active='系统配置')

# ══════════════════════════════════════════════════════════════
# P10 临时会话
# ══════════════════════════════════════════════════════════════
def p10():
    body = f'''      <div class="flex gap-4 h-[calc(100vh-13rem)] min-h-[520px]">

        <!-- 左：会话区 -->
        <div class="flex-1 flex flex-col min-w-0 bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow overflow-hidden">
          <div class="flex-1 overflow-y-auto px-6 py-6 space-y-6">

            <!-- 用户消息 -->
            <div class="flex justify-end">
              <div class="max-w-[80%] rounded-lg bg-[#00ffff]/10 border border-[#00ffff]/20 px-4 py-3">
                <p class="text-sm text-[#e0e0e0] leading-relaxed">用一句话解释什么是正向代理。</p>
              </div>
            </div>

            <!-- 助手消息：带边框卡片 + 思考过程折叠 -->
            <div class="flex gap-3">
              <div class="w-7 h-7 rounded-full bg-[#13131a] border border-[#1f1f2e] flex items-center justify-center flex-shrink-0 mt-1">
                <span class="w-2 h-2 rounded-sm bg-[#00ffff]"></span>
              </div>
              <div class="flex-1 min-w-0">
                <div class="rounded-lg border border-[#1f1f2e] bg-[#0d0d1a] overflow-hidden">
                  <div class="flex items-center gap-2 px-4 py-2.5 border-b border-[#1f1f2e] cursor-pointer">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#555577" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
                    <span class="text-xs text-[#8888aa]">已完成思考 · 1.2s</span>
                  </div>
                  <div class="px-4 py-3 text-xs text-[#555577] leading-relaxed border-b border-[#1f1f2e]">
                    用户问的是正向代理的定义。正向代理是客户端侧的代理：客户端主动把请求发给代理，由代理替它去访问目标服务器，服务端看到的是代理的 IP。
                  </div>
                  <div class="px-4 py-3">
                    <p class="text-sm text-[#e0e0e0] leading-relaxed">正向代理是站在客户端一侧的代理：客户端把请求交给它，由它代为访问目标服务器，服务端只看到代理的地址。</p>
                  </div>
                </div>
                <div class="flex items-center gap-3 mt-2 text-[10px] text-[#555577] font-mono">
                  <span>deepseek-v4-flash</span>
                  <span>·</span>
                  <span>1,284 → 412 tok</span>
                  <span>·</span>
                  <span>432ms</span>
                  <span>·</span>
                  <span class="text-[#00ffff]">精确</span>
                </div>
              </div>
            </div>

            <!-- 失败示例 -->
            <div class="flex gap-3">
              <div class="w-7 h-7 rounded-full bg-[#13131a] border border-[#1f1f2e] flex items-center justify-center flex-shrink-0 mt-1">
                <span class="w-2 h-2 rounded-sm bg-red-400"></span>
              </div>
              <div class="flex-1 min-w-0">
                <div class="rounded-lg border border-red-500/25 bg-red-500/5 px-4 py-3">
                  <p class="text-xs text-red-400 font-mono">429 rate_limited · upstream_429</p>
                  <p class="text-xs text-[#8888aa] mt-1 leading-relaxed">上游 sensetime-cn 窗口配额耗尽。已自动 fallback 到 modelscope-prod 并重试成功。</p>
                </div>
              </div>
            </div>
          </div>

          <!-- 输入区 -->
          <div class="border-t border-[#1f1f2e] p-4">
            <div class="rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] focus-within:border-[#00ffff] transition-colors">
              <textarea class="w-full h-20 px-3 py-2.5 bg-transparent text-sm text-[#e0e0e0] placeholder-[#555577] resize-none focus:outline-none" placeholder="输入消息，粘贴图片可直接发送…"></textarea>
              <div class="flex items-center justify-between px-3 pb-2.5">
                <span class="text-[11px] text-[#555577]">Enter 发送 · Shift+Enter 换行 · 粘贴图片</span>
                <button class="px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] font-medium hover:bg-[#00ffff]/25 transition-colors">发送</button>
              </div>
            </div>
          </div>
        </div>

        <!-- 右：参数侧栏 272px -->
        <div class="w-[272px] flex-shrink-0 bg-[#13131a] rounded-lg border border-[#1f1f2e] p-4 space-y-4 overflow-y-auto">
          <div>
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">协议</p>
            <div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1">
              <button class="flex-1 px-2 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">OpenAI</button>
              <button class="flex-1 px-2 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff]">Anthropic</button>
            </div>
            <p class="text-[11px] text-[#00ffff] font-mono mt-2">/v1/chat/completions</p>
          </div>

          <div>
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">模型</p>
            <div class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0]">deepseekV4Flash</div>
          </div>

          <div>
            <div class="flex items-center justify-between mb-2">
              <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">Temperature</p>
              <span class="text-xs font-mono text-[#00ffff]">0.7</span>
            </div>
            <div class="h-1.5 rounded-full bg-[#0d0d1a] overflow-hidden"><div class="h-full bg-[#00ffff] rounded-full" style="width:70%"></div></div>
          </div>

          <div>
            <div class="flex items-center justify-between mb-2">
              <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">Max Tokens</p>
              <span class="text-xs font-mono text-[#00ffff]">2048</span>
            </div>
            <div class="h-1.5 rounded-full bg-[#0d0d1a] overflow-hidden"><div class="h-full bg-[#00ffff] rounded-full" style="width:40%"></div></div>
          </div>

          <div class="flex items-center justify-between">
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">流式输出</p>
            <span class="w-9 h-5 rounded-full bg-[#00ffff]/25 border border-[#00ffff]/50 relative flex items-center px-0.5 justify-end"><span class="w-3.5 h-3.5 rounded-full bg-[#00ffff]"></span></span>
          </div>

          <div>
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-2">系统提示词</p>
            <textarea class="w-full h-24 px-3 py-2 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] placeholder-[#555577] resize-none focus:outline-none focus:border-[#00ffff]" placeholder="可选"></textarea>
          </div>

          <div class="pt-3 border-t border-[#1f1f2e] space-y-1.5 text-[11px]">
            <div class="flex justify-between"><span class="text-[#555577]">本次请求</span><span class="text-[#e0e0e0] font-mono">1.4s</span></div>
            <div class="flex justify-between"><span class="text-[#555577]">token</span><span class="text-[#e0e0e0] font-mono">1,284 → 412</span></div>
            <div class="flex justify-between"><span class="text-[#555577]">缓存命中</span><span class="text-green-400 font-mono">2,048</span></div>
          </div>
        </div>
      </div>'''
    return page('临时会话 // Chat', '// 与 API 代理对话测试',
                '<button class="px-3 py-1.5 rounded-lg text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/5 transition-colors">清空会话</button>', body, active='临时会话')

# ══════════════════════════════════════════════════════════════
# P1 使用指南
# ══════════════════════════════════════════════════════════════
def p1():
    def code_block(title, code):
        return f'''        <div class="bg-[#0a0a0f] rounded-lg border border-[#2a2a3e] overflow-hidden">
          <div class="flex items-center justify-between px-4 py-2 border-b border-[#1f1f2e]">
            <span class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">{title}</span>
            <button class="text-[11px] text-[#555577] hover:text-[#00ffff] transition-colors">复制</button>
          </div>
          <pre class="p-4 text-xs font-mono text-[#c4c4d4] leading-relaxed overflow-x-auto">{code}</pre>
        </div>'''

    body = f'''      <!-- 协议说明（原项目 Guide 页最高价值的一段） -->
      {CARD_OPEN}
        <div class="flex items-center gap-2 mb-2">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#facc15" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>
          <span class="text-xs text-[#e0e0e0] font-medium">协议由客户端入口决定</span>
        </div>
        <p class="text-xs text-[#8888aa]">一个供应商可同时支持 OpenAI 兼容接口和 Anthropic 原生接口，两个入口对应两个地址。</p>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
          <div class="bg-[#0a0a0f] rounded-md border border-[#1f1f2e] p-3">
            <p class="text-xs font-mono text-[#00ffff]">/v1/chat/completions</p>
            <p class="text-[11px] text-[#555577] mt-1">OpenAI 协议 · 鉴权 <span class="font-mono">Authorization: Bearer</span> · 基础地址<span class="font-mono text-[#e0e0e0]">末尾带 /v1</span></p>
          </div>
          <div class="bg-[#0a0a0f] rounded-md border border-[#1f1f2e] p-3">
            <p class="text-xs font-mono text-[#ff00ff]">/v1/messages</p>
            <p class="text-[11px] text-[#555577] mt-1">Anthropic 协议 · 鉴权 <span class="font-mono">x-api-key</span> · 基础地址<span class="font-mono text-[#e0e0e0]">不带 /v1</span></p>
          </div>
        </div>
      </div>

      <!-- 三个 Tab：OpenAI / Anthropic / 第三方工具 -->
      <div class="flex items-center gap-2">
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">OpenAI</button>
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">Anthropic</button>
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">第三方工具</button>
        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">错误处理</button>
      </div>

      {CARD_OPEN}
        <div class="mb-4">
          <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">OpenAI 兼容 // Setup</h3>
          <p class="text-xs text-[#555577] mt-0.5">// 改 base URL 与 Key 两处即可</p>
        </div>
        <div class="space-y-4">
{code_block('bash', NL.join(['<span style="color:#00ffff">export</span> OPENAI_BASE_URL=<span style="color:#3ecf75">"http://127.0.0.1:39000/v1"</span>', '<span style="color:#00ffff">export</span> OPENAI_API_KEY=<span style="color:#3ecf75">"sk-airouter-..."</span>']))}
{code_block('python', '<span style="color:#00ffff">from</span> openai <span style="color:#00ffff">import</span> OpenAI\\n\\nclient = OpenAI()  <span style="color:#555577"># 读上面的环境变量</span>\\nresp = client.chat.completions.create(\\n    model=<span style="color:#3ecf75">"deepseekV4Flash"</span>,\\n    messages=[{<span style="color:#3ecf75">"role"</span>: <span style="color:#3ecf75">"user"</span>, <span style="color:#3ecf75">"content"</span>: <span style="color:#3ecf75">"hello"</span>}],\\n)')}
        </div>
        <p class="text-xs text-[#555577] mt-4">// model 填别名（如 deepseekV4Flash），不要填上游真实模型 ID</p>
      </div>

      <!-- 错误处理 -->
      {CARD_FLUSH}
{card_header('错误处理 // Errors', '// 错误码与排查线索')}
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">
                <th class="text-left px-5 py-3 font-medium">状态码</th>
                <th class="text-left px-5 py-3 font-medium">error.code</th>
                <th class="text-left px-5 py-3 font-medium">含义与下一步</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#1f1f2e]">
              <tr><td class="px-5 py-3.5 text-xs font-mono text-green-400">401</td><td class="px-5 py-3.5 text-xs font-mono text-[#e0e0e0]">client_key_missing</td><td class="px-5 py-3.5 text-xs text-[#8888aa]">没带 Bearer；检查环境变量</td></tr>
              <tr><td class="px-5 py-3.5 text-xs font-mono text-yellow-400">404</td><td class="px-5 py-3.5 text-xs font-mono text-[#e0e0e0]">model_not_found</td><td class="px-5 py-3.5 text-xs text-[#8888aa]">别名不存在；去智能路由页创建</td></tr>
              <tr><td class="px-5 py-3.5 text-xs font-mono text-yellow-400">429</td><td class="px-5 py-3.5 text-xs font-mono text-[#e0e0e0]">rate_limited</td><td class="px-5 py-3.5 text-xs text-[#8888aa]">全部候选配额耗尽；看告警页</td></tr>
              <tr><td class="px-5 py-3.5 text-xs font-mono text-red-400">503</td><td class="px-5 py-3.5 text-xs font-mono text-[#e0e0e0]">all_failed</td><td class="px-5 py-3.5 text-xs text-[#8888aa]">所有候选都失败；用 trace_id 查日志</td></tr>
              <tr><td class="px-5 py-3.5 text-xs font-mono text-red-400">500</td><td class="px-5 py-3.5 text-xs font-mono text-[#e0e0e0]">internal_error</td><td class="px-5 py-3.5 text-xs text-[#8888aa]">网关自身异常；带 trace_id 反馈</td></tr>
            </tbody>
          </table>
        </div>
        <div class="px-5 py-3 border-t border-[#1f1f2e]">
          <p class="text-xs text-[#555577]">每个响应都带 <span class="font-mono text-[#00ffff]">X-Trace-Id</span>，可直接在请求日志里检索。</p>
        </div>
      </div>'''
    return page('使用指南 // Guide', '// 将代理服务接入你的工具和项目',
                '''<div>
            <span class="text-xs text-[#8888aa]">OpenAI 端</span>
            <div class="flex items-center gap-1 bg-[#13131a] rounded-md border border-[#1f1f2e] px-2.5 py-1">
              <code class="text-xs font-mono text-[#00ffff]">127.0.0.1:39000/v1</code>
            </div>
          </div>
          <div>
            <span class="text-xs text-[#8888aa]">Anthropic 端</span>
            <div class="flex items-center gap-1 bg-[#13131a] rounded-md border border-[#1f1f2e] px-2.5 py-1">
              <code class="text-xs font-mono text-[#ff00ff]">127.0.0.1:39000</code>
            </div>
          </div>''', body, active='使用指南')

# ══════════════════════════════════════════════════════════════
# P11 模型目录
# ══════════════════════════════════════════════════════════════
def p11():
    groups = [
        ('modelscope-prod', [
            ('deepseek-v4-flash', 'discovered', 'active', '12:12', ''),
            ('deepseek-v4-lite', 'discovered', 'active', '12:12', ''),
            ('deepseek-v3-flash', 'legacy', 'active', '—', '迁移保留'),
            ('qwen3-72b', 'manual', 'active', '—', '人工命名 X'),
        ]),
        ('sensetime-cn', [
            ('SenseChat-5', 'discovered', 'active', '12:12', ''),
            ('SenseChat-Vision', 'discovered', 'unavailable', '12:12', '上游已下线'),
        ]),
        ('cursor-subscription', [
            ('claude-sonnet-4', 'discovered', 'active', '12:12', ''),
            ('deepseek-v4-flash', 'discovered', 'active', '12:12', '冲突 · 需复核'),
        ]),
    ]
    blocks = []
    for acc, rows in groups:
        trs = []
        for real, src, st, seen, note in rows:
            src_cls = {'discovered': 'text-[#00ffff]', 'manual': 'text-purple-400', 'legacy': 'text-[#8888aa]'}[src]
            st_badge = ('bg-green-500/10 text-green-400 border-green-500/20' if st == 'active'
                        else 'bg-red-500/10 text-red-400 border-red-500/20')
            st_txt = '可用' if st == 'active' else '已下线'
            note_html = f'<span class="text-[11px] text-yellow-400">{note}</span>' if note else ''
            trs.append(f'''                <tr class="hover:bg-[#0d0d1a] transition-colors">
                  <td class="px-5 py-3.5"><span class="text-sm font-mono text-[#e0e0e0]">{real}</span>{note_html}</td>
                  <td class="px-5 py-3.5"><span class="text-xs font-mono {src_cls}">{src}</span></td>
                  <td class="px-5 py-3.5"><span class="text-xs px-2 py-0.5 rounded-full border {st_badge} font-medium">{st_txt}</span></td>
                  <td class="px-5 py-3.5 text-xs text-[#555577] font-mono">{seen}</td>
                </tr>''')
        blocks.append(f'''      {CARD_FLUSH}
{card_header(acc, f'// {len(rows)} 个模型')}
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">
                <th class="text-left px-5 py-3 font-medium">真实模型 ID</th>
                <th class="text-left px-5 py-3 font-medium">来源</th>
                <th class="text-left px-5 py-3 font-medium">状态</th>
                <th class="text-left px-5 py-3 font-medium">最后可见</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#1f1f2e]">
{chr(10).join(trs)}
            </tbody>
          </table>
        </div>
      </div>''')

    body = f'''      <!-- 同步状态条 -->
      {CARD_OPEN}
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-3">
            <span class="w-2 h-2 rounded-sm bg-green-400"></span>
            <div>
              <p class="text-sm text-[#e0e0e0]">上次刷新 12:12 · 成功</p>
              <p class="text-xs text-[#555577] mt-0.5">新增 2 · 下线 1 · 冲突 1 · 人工项未被覆盖</p>
            </div>
          </div>
          <div class="flex items-center gap-3">
            <span class="text-xs text-[#555577]">下次 18:12</span>
            <button class="px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] hover:bg-[#00ffff]/25 transition-colors">立即刷新</button>
          </div>
        </div>
        <div class="mt-3 pt-3 border-t border-[#1f1f2e]">
          <p class="text-xs text-[#555577]">// 目录<span class="text-[#e0e0e0]">只读于选路</span>：请求走哪些候选只由 alias_bindings 决定；刷新失败保留上次快照，绝不清空。</p>
        </div>
      </div>

{chr(10).join(blocks)}'''
    return page('模型目录 // Catalog', '// 从已配置供应商的标准 /v1/models 拉取',
                BTN_REFRESH, body, active='模型目录')

# ══════════════════════════════════════════════════════════════
# P12 插件管理
# ══════════════════════════════════════════════════════════════
def p12():
    plugins = [
        ('cursor-subscription', '0.3.1', 'enabled', 'green', 3, ['~/.cursor/state.vscdb', '~/.config/Cursor/'], ['api.cursor.sh']),
        ('copilot-subscription', '0.2.0', 'disabled', 'gray', 2, ['~/.config/github-copilot/hosts.json'], ['api.githubcopilot.com']),
        ('zcode-bridge', '0.1.4', 'error', 'red', 1, ['~/.zcode/auth.json'], ['api.zcode.dev']),
    ]
    cards = []
    for name, ver, st, col, perms, paths, hosts in plugins:
        st_txt = {'enabled': '已启用', 'disabled': '未启用', 'error': '清单校验失败'}[st]
        paths_html = ''.join(f'<code class="block text-[11px] font-mono text-[#8888aa] truncate">{p}</code>' for p in paths)
        hosts_html = ''.join(f'<code class="text-[11px] font-mono text-[#00ffff]">{h}</code> ' for h in hosts)
        toggle = ('<span class="w-9 h-5 rounded-full bg-[#00ffff]/25 border border-[#00ffff]/50 relative flex items-center px-0.5 justify-end"><span class="w-3.5 h-3.5 rounded-full bg-[#00ffff]"></span></span>'
                  if st == 'enabled' else
                  '<span class="w-9 h-5 rounded-full bg-[#1f1f2e] border border-[#2a2a3e] relative flex items-center px-0.5"><span class="w-3.5 h-3.5 rounded-full bg-[#555577]"></span></span>')
        cards.append(f'''      {CARD_OPEN}
        <div class="flex items-start justify-between mb-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <h3 class="text-sm font-medium text-[#e0e0e0] truncate">{name}</h3>
              <span class="text-[10px] font-mono text-[#555577]">v{ver}</span>
            </div>
            <p class="text-xs mt-1 text-{col}-400">{st_txt}</p>
          </div>
          {toggle}
        </div>

        <div class="rounded-lg border border-[#1f1f2e] bg-[#0a0a0f] p-3 space-y-2">
          <div>
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">将读取的本机路径 · {len(paths)} 项</p>
            {paths_html}
          </div>
          <div>
            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em] mb-1">出站域名 · {len(hosts)} 项</p>
            {hosts_html}
          </div>
        </div>

        <div class="flex items-center justify-between mt-3">
          <span class="text-[11px] text-[#555577]">{perms} 项权限 · 进程内执行</span>
          <button class="text-xs text-[#00ffff] hover:underline">逐项授权</button>
        </div>
      </div>''')

    body = f'''      <!-- 风险提示：这是本版唯一新增的高危项（NR-22 4×5=20） -->
      <div class="rounded-lg border border-red-500/20 bg-red-500/5 p-4 flex items-start gap-3">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f38ba8" stroke-width="2.5" class="mt-0.5 flex-shrink-0"><path d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z"/></svg>
        <div>
          <p class="text-xs text-[#e0e0e0] font-medium">插件是进程内代码执行</p>
          <p class="text-xs text-[#8888aa] mt-1 leading-relaxed">启用后插件可读取下方列出的路径、发起出站请求。默认全部停用，必须逐项确认路径才能启用。</p>
        </div>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
{chr(10).join(cards)}
      </div>

      {CARD_OPEN}
        <div class="flex items-center justify-between">
          <div>
            <p class="text-sm text-[#e0e0e0]">自动发现订阅账号</p>
            <p class="text-xs text-[#555577] mt-0.5">// 默认关闭 · 不静默读取 Keychain</p>
          </div>
          <span class="w-9 h-5 rounded-full bg-[#1f1f2e] border border-[#2a2a3e] relative flex items-center px-0.5"><span class="w-3.5 h-3.5 rounded-full bg-[#555577]"></span></span>
        </div>
      </div>'''
    return page('插件管理 // Plugins', '// 自研订阅型插件 · 默认全停 · 逐项授权',
                '<button class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">查看清单规范</button>', body, active='插件管理')

# ══════════════════════════════════════════════════════════════
# 生成
# ══════════════════════════════════════════════════════════════
PAGES = {
    'p1-guide.html': p1,
    'p2-dashboard.html': None,       # 用 clone.html 直接复制
    'p3-suppliers.html': p3,
    'p4-provider-types.html': p4,
    'p5-routing.html': p5,
    'p6-logs.html': p6,
    'p7-alerts.html': p7,
    'p8-api-keys.html': p8,
    'p9-config.html': p9,
    'p10-chat.html': p10,
    'p11-catalog.html': p11,
    'p12-plugins.html': p12,
}

def main():
    OUT.mkdir(exist_ok=True)
    for name, fn in PAGES.items():
        path = OUT / name
        if fn is None:
            path.write_text(src, encoding='utf-8')
            print(f'  {name:26s} (沿用复刻版) {len(src)//1024}KB')
        else:
            html = fn()
            # 代码块里的字面量 \n 必须转成真换行，否则 pre 内会挤成一行
            html = html.replace(chr(92) + 'n', chr(10))
            path.write_text(html, encoding='utf-8')
            print(f'  {name:26s} {len(html)//1024}KB')
    print(f'\n共 {len(PAGES)} 页 → {OUT}')

if __name__ == '__main__':
    main()
