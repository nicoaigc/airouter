#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
第二遍注入：重复结构（列表项 / 卡片）按顺序批量打标。

第一遍用精确字符串替换，一处一处对；
重复结构没法用唯一串定位，改用「按出现顺序」赋值 —— 顺序稳定，且脚本可重入。
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROTO = ROOT / 'prototype'


def sequential(html, pattern, attrs, start=0):
    """给 pattern 的每处匹配按顺序插入 attrs[i]，已带标记的跳过。"""
    count = [0]

    def repl(m):
        idx = count[0]
        count[0] += 1
        if idx < start:
            return m.group(0)
        i = idx - start
        if i >= len(attrs) or not attrs[i]:
            return m.group(0)
        tag = m.group(0)
        if 'data-' in tag and attrs[i].split('=')[0] in tag:
            return tag
        # 插到 class 之前，保持属性顺序稳定
        return tag.replace('<tr ', '<tr ' + attrs[i] + ' ', 1) if tag.startswith('<tr ') else tag

    return re.sub(pattern, repl, html)


def main():
    report = []

    # ── P5：候选绑定项（含首项，第一遍只标了第一个）
    p = PROTO / 'p5-routing.html'
    src = p.read_text(encoding='utf-8')
    n_before = src.count('data-bind-item')
    order = ['', '', '']  # 首项已有，其余按顺序补
    counter = [0]

    def bind_repl(m):
        idx = counter[0]
        counter[0] += 1
        tag = m.group(0)
        if 'data-bind-item' in tag:
            return tag
        return tag.replace('<div ', '<div data-bind-item ', 1)

    src = re.sub(r'<div class="flex items-center gap-3 px-4 py-3 bg-\[#0d0d1a\] border border-\[#1f1f2e\] rounded-lg" draggable="true">',
                 bind_repl, src)
    # 序号 span 打标，便于拖动后重排
    src = re.sub(r'<span class="w-5 h-5 rounded bg-\[#1f1f2e\] flex items-center justify-center text-\[10px\] font-bold text-\[#8888aa\]">',
                 '<span class="w-5 h-5 rounded bg-[#1f1f2e] flex items-center justify-center text-[10px] font-bold text-[#8888aa]" data-bind-rank>', src)
    # 每个候选的 × 按钮
    src = src.replace('<button class="text-[#555577] hover:text-red-400 transition-colors">×</button>',
                      '<button class="text-[#555577] hover:text-red-400 transition-colors" data-del-bind aria-label="移除该候选">×</button>')
    # 空态占位（默认隐藏）
    if 'data-bind-empty' not in src:
        src = src.replace(
            '            </div>\n\n            <div class="mt-5 pt-4 border-t border-[#1f1f2e] grid grid-cols-3 gap-4 text-xs">',
            '            </div>\n\n            <div data-bind-empty style="display:none" class="mt-3 px-4 py-6 text-center border border-dashed border-[#2a2a3e] rounded-lg">\n'
            '              <p class="text-xs text-[#555577]">这个别名还没有候选</p>\n'
            '              <p class="text-[11px] text-[#555577] mt-1">候选为空时请求会直接返回 404 model_not_found</p>\n'
            '            </div>\n\n            <div class="mt-5 pt-4 border-t border-[#1f1f2e] grid grid-cols-3 gap-4 text-xs">', 1)
    p.write_text(src, encoding='utf-8')
    report.append(('p5-routing.html', src.count('data-bind-item'), src.count('data-del-bind')))

    # ── P6：日志行
    p = PROTO / 'p6-logs.html'
    src = p.read_text(encoding='utf-8')
    idx = [0]

    def row_repl(m):
        i = idx[0]
        idx[0] += 1
        tag = m.group(0)
        if 'data-log-row' in tag:
            return tag
        return tag.replace('<tr ', f'<tr data-log-row="{i}" ', 1)

    src = re.sub(r'<tr class="hover:bg-\[#0d0d1a\] transition-colors cursor-pointer">', row_repl, src)
    # 空态提示
    if 'data-log-empty' not in src:
        src = src.replace(
            '            </tbody>\n          </table>\n        </div>\n\n        <div class="flex items-center justify-between px-5 py-4 border-t border-[#1f1f2e]">',
            '            </tbody>\n          </table>\n          <div data-log-empty style="display:none" class="px-5 py-10 text-center">\n'
            '            <p class="text-xs text-[#555577]">没有匹配的请求</p>\n'
            '            <p class="text-[11px] text-[#555577] mt-1">放宽条件，或清除筛选后重试</p>\n'
            '          </div>\n        </div>\n\n        <div class="flex items-center justify-between px-5 py-4 border-t border-[#1f1f2e]">', 1)
    # 「本页显示 N 条」放到分页左侧
    if 'data-log-shown' not in src:
        src = src.replace('<span class="text-xs text-[#555577]" data-page-info>第 1 / 212 页 · 共 1,482 条</span>',
                          '<span class="text-xs text-[#555577]" data-page-info>第 1 / 212 页 · 共 1,482 条</span>\n'
                          '          <span class="text-xs text-[#555577] ml-3" data-log-shown></span>', 1)
    p.write_text(src, encoding='utf-8')
    report.append(('p6-logs.html', src.count('data-log-row="'), src.count('data-log-empty')))

    # ── P7：告警卡片
    p = PROTO / 'p7-alerts.html'
    src = p.read_text(encoding='utf-8')

    CARDS = [
        ('bad', 'p3-suppliers.html', '1', 'SenseChat-Vision 已熔断'),
        ('warn', 'p2-dashboard.html', '1', 'sensetime-cn 配额 91%'),
        ('info', 'p11-catalog.html', '0', '模型目录已刷新'),
        ('warn', 'p12-plugins.html', '1', '插件凭据将过期'),
        ('info', 'p6-logs.html', '0', '日志清理完成'),
    ]
    i = [0]

    def card_repl(m):
        tag = m.group(0)
        if 'data-alert-card' in tag:
            return tag
        k = i[0]
        i[0] += 1
        if k >= len(CARDS):
            return tag
        lv, to, unread, title = CARDS[k]
        extra = f' data-alert-card data-alert-lv="{lv}" data-alert-to="{to}" data-alert-to-name="{title}" data-unread="{unread}"'
        return tag.replace('<div class="flex items-start gap-3', '<div' + extra + ' class="flex items-start gap-3', 1)

    src = re.sub(r'<div class="flex items-start gap-3 p-3 rounded-lg bg-\[#0d0d1a\] border border-(?:red|yellow|blue)-500/20">',
                 card_repl, src)

    # 未读方点：插在标题前（未读的 3 条）
    for title in ['SenseChat-Vision 已熔断', 'sensetime-cn 配额 91%', '插件 cursor-subscription 凭据将过期']:
        old = f'<span class="text-sm font-medium text-[#e0e0e0]">{title}</span>'
        new = (f'<span style="display:flex;align-items:center;gap:6px">'
               f'<span data-unread-dot style="width:5px;height:5px;border-radius:1px;background:#00ffff;flex-shrink:0"></span>'
               f'<span class="text-sm font-medium text-[#e0e0e0]" data-alert-title>{title}</span></span>')
        src = src.replace(old, new, 1)

    # 已读的两条也给标题打标（保持结构一致）
    for title in ['模型目录已刷新', '日志清理完成']:
        old = f'<span class="text-sm font-medium text-[#e0e0e0]">{title}</span>'
        new = f'<span class="text-sm font-medium text-[#e0e0e0]" data-alert-title>{title}</span>'
        src = src.replace(old, new, 1)

    # 每条加「忽略」按钮，放在时间前面
    src = re.sub(
        r'(<span class="text-xs text-\[#555577\]">(?:2 分钟前|8 分钟前|15 分钟前|1 小时前|3 小时前)</span>)',
        lambda m: ('<span style="display:flex;align-items:center;gap:10px;flex-shrink:0">'
                   '<button class="text-[11px] text-[#555577] hover:text-red-400 transition-colors" data-alert-dismiss>忽略</button>'
                   + m.group(1) + '</span>'),
        src)

    # 空态
    if 'data-alert-empty' not in src:
        src = src.replace(
            '        </div>\n      </div>\n\n    </div>\n\n    <!-- Footer -->',
            '        </div>\n'
            '        <div data-alert-empty style="display:none" class="py-12 text-center">\n'
            '          <p class="text-xs text-[#555577]">没有这一级别的告警</p>\n'
            '          <p class="text-[11px] text-[#555577] mt-1">切到「全部」看完整列表</p>\n'
            '        </div>\n'
            '      </div>\n\n    </div>\n\n    <!-- Footer -->', 1)
    p.write_text(src, encoding='utf-8')
    report.append(('p7-alerts.html', src.count('data-alert-card'), src.count('data-alert-dismiss')))

    # ── P12：插件卡片 + 开关 + 授权按钮
    p = PROTO / 'p12-plugins.html'
    src = p.read_text(encoding='utf-8')

    PLUGINS = [
        ('cursor-subscription', '0', '已启用'),
        ('copilot-subscription', '0', '未启用'),
        ('zcode-bridge', '1', '清单校验失败'),
    ]
    j = [0]

    def card_repl2(m):
        tag = m.group(0)
        if 'data-plugin-card' in tag:
            return tag
        k = j[0]
        j[0] += 1
        if k >= len(PLUGINS):
            return tag
        pid, broken, _ = PLUGINS[k]
        return tag.replace('<div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] p-5 neon-glow">',
                           f'<div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] p-5 neon-glow" data-plugin-card="{pid}" data-broken="{broken}">', 1)

    src = re.sub(r'<div class="bg-\[#13131a\] rounded-lg border border-\[#1f1f2e\] p-5 neon-glow">', card_repl2, src, count=3)

    # 状态文字打标
    for old, new in [
        ('<p class="text-xs mt-1 text-green-400">已启用</p>', '<p class="text-xs mt-1 text-green-400" data-plugin-state>已启用</p>'),
        ('<p class="text-xs mt-1 text-gray-400">未启用</p>', '<p class="text-xs mt-1 text-gray-400" data-plugin-state>未启用</p>'),
        ('<p class="text-xs mt-1 text-red-400">清单校验失败</p>', '<p class="text-xs mt-1 text-red-400" data-plugin-state>清单校验失败</p>'),
    ]:
        src = src.replace(old, new, 1)

    # 权限路径 / 域名打标（授权抽屉要按卡片读）
    src = re.sub(r'<code class="block text-\[11px\] font-mono text-\[#8888aa\] truncate">',
                 '<code class="block text-[11px] font-mono text-[#8888aa] truncate" data-perm="path">', src)
    src = re.sub(r'<code class="text-\[11px\] font-mono text-\[#00ffff\]">',
                 '<code class="text-[11px] font-mono text-[#00ffff]" data-perm="host">', src)

    # 三个插件开关
    sw = [0]
    ON = ['1', '0', '0']

    def sw_repl(m):
        tag = m.group(0)
        if 'data-switch' in tag:
            return tag
        k = sw[0]
        sw[0] += 1
        if k >= 3:
            return tag  # 第 4 个是「自动发现」，单独处理
        return tag.replace('<span class="w-9 h-5 rounded-full',
                           f'<span data-switch data-on="{ON[k]}" role="switch" aria-checked="{"true" if ON[k]=="1" else "false"}" tabindex="0" class="w-9 h-5 rounded-full', 1)

    src = re.sub(r'<span class="w-9 h-5 rounded-full[^"]*">', sw_repl, src)

    # 自动发现开关
    if 'data-discover' not in src:
        src = src.replace(
            '<span class="w-9 h-5 rounded-full bg-[#1f1f2e] border border-[#2a2a3e] relative flex items-center px-0.5"><span class="w-3.5 h-3.5 rounded-full bg-[#555577]"></span></span>\n        </div>\n      </div>\n\n    </div>',
            '<span data-discover data-on="0" role="switch" aria-checked="false" tabindex="0" class="w-9 h-5 rounded-full bg-[#1f1f2e] border border-[#2a2a3e] relative flex items-center px-0.5 cursor-pointer"><span class="w-3.5 h-3.5 rounded-full bg-[#555577]"></span></span>\n        </div>\n      </div>\n\n    </div>', 1)

    # 三个「逐项授权」按钮
    auth = [0]
    AUTH = ['cursor-subscription', 'copilot-subscription', 'zcode-bridge']

    def auth_repl(m):
        tag = m.group(0)
        if 'data-auth-plugin' in tag:
            return tag
        k = auth[0]
        auth[0] += 1
        if k >= 3:
            return tag
        return tag.replace('<button class="text-xs text-[#00ffff] hover:underline">逐项授权</button>',
                           f'<button class="text-xs text-[#00ffff] hover:underline" data-auth-plugin="{AUTH[k]}">逐项授权</button>', 1)

    src = re.sub(r'<button class="text-xs text-\[#00ffff\] hover:underline">逐项授权</button>', auth_repl, src)
    p.write_text(src, encoding='utf-8')
    report.append(('p12-plugins.html', src.count('data-plugin-card'), src.count('data-auth-plugin')))

    print('=== 第二遍注入 ===')
    for name, a, b in report:
        print(f'  {name}  标记 {a} / 附属 {b}')
    print('\n✓ 完成')
    return 0


if __name__ == '__main__':
    sys.exit(main())
