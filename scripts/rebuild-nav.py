#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
重建 design/clone.html 的侧栏导航 —— 13 个页面，全部沿用 demo 的类名与结构。
单独抽出来做，避免和页面生成逻辑纠缠。
"""
import re, pathlib

P = pathlib.Path('design/clone.html')
h = P.read_text(encoding='utf-8')

IDLE_CYAN = 'flex items-center gap-3 px-3 py-2 rounded-lg text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/5 text-sm transition-all duration-200'
IDLE_FX = 'flex items-center gap-3 px-3 py-2 rounded-lg text-[#8888aa] hover:text-[#ff00ff] hover:bg-[#ff00ff]/5 text-sm transition-all duration-200'
ACTIVE_CYAN = 'flex items-center gap-3 px-3 py-2 rounded-lg bg-[#00ffff]/10 text-[#00ffff] text-sm font-medium neon-glow'
ACTIVE_FX = 'flex items-center gap-3 px-3 py-2 rounded-lg bg-[#ff00ff]/10 text-[#ff00ff] text-sm font-medium neon-glow'

ICONS = {
    '用量分析': '<path stroke-linecap="round" stroke-linejoin="round" d="M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z" />',
    '请求日志': '<path stroke-linecap="round" stroke-linejoin="round" d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />',
    '临时会话': '<path stroke-linecap="round" stroke-linejoin="round" d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />',
    '使用指南': '<path stroke-linecap="round" stroke-linejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />',
    '告警': '<path stroke-linecap="round" stroke-linejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />',
    '供应商管理': '<path stroke-linecap="round" stroke-linejoin="round" d="M5 12h14M5 12a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v4a2 2 0 01-2 2M5 12a2 2 0 00-2 2v4a2 2 0 002 2h14a2 2 0 002-2v-4a2 2 0 00-2-2m-2-4h.01M17 16h.01" />',
    '供应商类型': '<path stroke-linecap="round" stroke-linejoin="round" d="M6.429 9.75L2.25 12l4.179 2.25m0-4.5l5.571 3 5.571-3m-11.142 0L2.25 7.5 12 2.25l9.75 5.25-4.179 2.25m0 0L21.75 12l-4.179 2.25m0 0l4.179 2.25L12 21.75 2.25 16.5l4.179-2.25m11.142 0l-5.571 3-5.571-3" />',
    '智能路由': '<path stroke-linecap="round" stroke-linejoin="round" d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5" />',
    'API Keys': '<path stroke-linecap="round" stroke-linejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" />',
    '模型目录': '<path stroke-linecap="round" stroke-linejoin="round" d="M3.75 12h16.5m-16.5 3.75h16.5M3.75 19.5h16.5M5.625 4.5h12.75a1.875 1.875 0 010 3.75H5.625a1.875 1.875 0 010-3.75z" />',
    '插件管理': '<path stroke-linecap="round" stroke-linejoin="round" d="M14.25 6.087c0-.355.186-.676.401-.959.221-.29.349-.634.349-1.003 0-1.036-1.007-1.875-2.25-1.875s-2.25.84-2.25 1.875c0 .369.128.713.349 1.003.215.283.401.604.401.959v0a.64.64 0 01-.657.643 48.39 48.39 0 01-4.163-.3c.186 1.613.293 3.25.315 4.907a.656.656 0 01-.658.663v0c-.355 0-.676-.186-.959-.401a1.647 1.647 0 00-1.003-.349c-1.036 0-1.875 1.007-1.875 2.25s.84 2.25 1.875 2.25c.369 0 .713-.128 1.003-.349.283-.215.604-.401.959-.401v0c.31 0 .555.26.532.57a48.039 48.039 0 01-.642 5.056c1.518.19 3.058.309 4.616.354a.64.64 0 00.657-.643v0c0-.355-.186-.676-.401-.959a1.647 1.647 0 01-.349-1.003c0-1.035 1.008-1.875 2.25-1.875 1.243 0 2.25.84 2.25 1.875 0 .369-.128.713-.349 1.003-.215.283-.4.604-.4.959v0c0 .333.277.599.61.58a48.1 48.1 0 005.427-.63 48.05 48.05 0 00.582-4.717.532.532 0 00-.533-.57v0c-.355 0-.676.186-.959.401-.29.221-.634.349-1.003.349-1.035 0-1.875-1.007-1.875-2.25s.84-2.25 1.875-2.25c.37 0 .713.128 1.003.349.283.215.604.401.96.401v0a.656.656 0 00.658-.663 48.422 48.422 0 00-.37-5.36c-1.886.342-3.81.574-5.766.689a.578.578 0 01-.61-.58v0z" />',
    '系统配置': '<path stroke-linecap="round" stroke-linejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 11-3 0m3 0a1.5 1.5 0 10-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m-9.75 0h9.75" />',
}

GROUPS = [
    ('Overview', ['用量分析', '请求日志', '临时会话', '使用指南']),
    ('System', ['供应商管理', '供应商类型', '智能路由', 'API Keys', '告警', '模型目录', '插件管理', '系统配置']),
]

FILLED = {'用量分析'}   # demo 默认高亮首页


def nav_item(label, is_fx):
    cls = ACTIVE_CYAN if (label in FILLED and not is_fx) else (IDLE_FX if is_fx else IDLE_CYAN)
    return (f'      <a href="#" class="{cls}">\n'
            f'        <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">\n'
            f'          {ICONS[label]}\n'
            f'        </svg>\n'
            f'        {label}\n'
            f'      </a>')


parts = ['    <nav class="flex-1 px-3 py-4 space-y-1 overflow-y-auto">']
for idx, (gname, items) in enumerate(GROUPS):
    if idx == 0:
        parts.append(f'      <p class="px-3 mb-2 text-[10px] font-medium text-[#555577] uppercase tracking-[0.15em]">{gname}</p>')
    else:
        parts.append(f'      <p class="px-3 mt-6 mb-2 text-[10px] font-medium text-[#555577] uppercase tracking-[0.15em]">{gname}</p>')
    is_fx = (gname == 'System')
    for it in items:
        parts.append(nav_item(it, is_fx))
parts.append('    </nav>')
new_nav = '\n\n'.join(parts)

i = h.index('<nav class="flex-1')
j = h.index('</nav>', i) + len('</nav>')
h = h[:i] + new_nav + h[j:]

P.write_text(h, encoding='utf-8', newline='\n')

# 校验
nav = re.search(r'<nav class="flex-1.*?</nav>', h, re.S).group(0)
items = re.findall(r'</svg>\s*([^<]+?)\s*</a>', nav, re.S)
print('侧栏项数:', len(items))
for x in items:
    print('  -', x)
