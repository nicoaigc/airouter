#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
为 12 页原型注入交互钩子与脚本引用。

为什么用脚本而不是手改：
  12 个文件、每个要改 6~10 处，手改必然漏（此前就漏过整段侧栏）。
  脚本做法是「幂等」的：重复跑不会叠加，缺什么补什么。

注入内容：
  1. <head> 尾部：proto.css / proto.core.js / 页面模块
  2. <body> 加 data-page
  3. 各页具体元素的 data-* 钩子
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROTO = ROOT / 'prototype'

CSS = '  <link rel="stylesheet" href="assets/proto.css" />\n'
SCRIPTS = (
    '  <script src="assets/proto.core.js"></script>\n'
    '  <script src="assets/proto.pages.js"></script>\n'
    '  <script src="assets/proto.pages2.js"></script>\n'
)

# 每页：文件名 -> (data-page, [(说明, 旧串, 新串), ...])
PAGES = {}


def add(name, page, edits):
    PAGES[name] = (page, edits)


# ────────────────────────────── P1 使用指南
add('p1-guide.html', 'guide', [
    (
        'Tab 容器挂 data-guide-tabs + 每个按钮 data-seg',
        '<div class="flex items-center gap-2">\n'
        '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">OpenAI</button>\n'
        '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">Anthropic</button>\n'
        '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">第三方工具</button>\n'
        '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">错误处理</button>\n'
        '      </div>',
        '<div class="flex items-center gap-2" data-guide-tabs role="tablist" aria-label="接入方式">\n'
        '        <button data-seg="openai" role="tab" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">OpenAI</button>\n'
        '        <button data-seg="anthropic" role="tab" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">Anthropic</button>\n'
        '        <button data-seg="tools" role="tab" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">第三方工具</button>\n'
        '        <button data-seg="errors" role="tab" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">错误处理</button>\n'
        '      </div>',
    ),
    (
        'Setup 卡片改成 Tab 驱动的容器（内容由脚本渲染）',
        '      <div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] p-5 neon-glow">\n'
        '        <div class="mb-4">\n'
        '          <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">OpenAI 兼容 // Setup</h3>\n'
        '          <p class="text-xs text-[#555577] mt-0.5">// 改 base URL 与 Key 两处即可</p>\n'
        '        </div>\n'
        '        <div class="space-y-4">',
        '      <div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] p-5 neon-glow">\n'
        '        <div class="mb-4">\n'
        '          <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">OpenAI 兼容 // Setup</h3>\n'
        '          <p class="text-xs text-[#555577] mt-0.5">// 改 base URL 与 Key 两处即可</p>\n'
        '        </div>\n'
        '        <div class="space-y-4" data-guide-body>',
    ),
    (
        '错误处理卡片挂 data-guide-errors（Tab 切到错误处理时显示）',
        '      <!-- 错误处理 -->\n'
        '      <div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow">',
        '      <!-- 错误处理 -->\n'
        '      <div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow" data-guide-errors style="display:none">',
    ),
    (
        '两个端点地址挂 data-endpoint 可点击复制',
        '<code class="text-xs font-mono text-[#00ffff]">127.0.0.1:39000/v1</code>',
        '<code class="text-xs font-mono text-[#00ffff]" data-endpoint="http://127.0.0.1:39000/v1">127.0.0.1:39000/v1</code>',
    ),
    (
        'Anthropic 端点',
        '<code class="text-xs font-mono text-[#ff00ff]">127.0.0.1:39000</code>',
        '<code class="text-xs font-mono text-[#ff00ff]" data-endpoint="http://127.0.0.1:39000">127.0.0.1:39000</code>',
    ),
])

# ────────────────────────────── P2 用量分析
add('p2-dashboard.html', 'dashboard', [
    (
        '时间窗容器挂 data-window + data-seg',
        '<div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1">\n'
        '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0] transition-all">今天</button>\n'
        '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">1 天</button>\n'
        '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">7 天</button>\n'
        '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">30 天</button>\n'
        '          </div>',
        '<div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1" data-window role="group" aria-label="时间范围">\n'
        '            <button data-seg="today" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0] transition-all">今天</button>\n'
        '            <button data-seg="d1" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">1 天</button>\n'
        '            <button data-seg="d7" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">7 天</button>\n'
        '            <button data-seg="d30" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">30 天</button>\n'
        '          </div>',
    ),
    ('KPI 总请求', '<span class="text-2xl font-bold text-[#e0e0e0]">1,482</span>',
     '<span class="text-2xl font-bold text-[#e0e0e0]" data-kpi="req">1,482</span>'),
    ('KPI 成功率', '<span class="text-2xl font-bold text-[#e0e0e0]">99.1%</span>',
     '<span class="text-2xl font-bold text-[#e0e0e0]" data-kpi="rate">99.1%</span>'),
    ('成功率进度条', '<div class="h-full bg-gradient-to-r from-green-400 to-green-500 rounded" style="width: 99.1%"></div>',
     '<div class="h-full bg-gradient-to-r from-green-400 to-green-500 rounded" style="width: 99.1%" data-rate-bar></div>'),
    ('KPI Token 总数', '<span class="text-2xl font-bold text-[#e0e0e0]">2.31</span>',
     '<span class="text-2xl font-bold text-[#e0e0e0]" data-kpi="tok">2.31</span>'),
    ('KPI 平均首字节', '<span class="text-2xl font-bold text-[#e0e0e0]">1.24</span>',
     '<span class="text-2xl font-bold text-[#e0e0e0]" data-kpi="ttft">1.24</span>'),
    ('趋势图挂 data-trend-chart', '<svg class="w-full" viewBox="0 0 700 200" preserveAspectRatio="none">',
     '<svg class="w-full" viewBox="0 0 700 200" preserveAspectRatio="none" data-trend-chart>'),
    ('缓存命中环形值', '<span class="text-xl font-bold text-[#e0e0e0]">66.1%</span>',
     '<span class="text-xl font-bold text-[#e0e0e0]" data-donut-value>66.1%</span>'),
    ('环形第一段弧', 'stroke-dasharray="199.4 301.6" stroke-dashoffset="0"',
     'stroke-dasharray="199.4 301.6" stroke-dashoffset="0" data-donut-arc'),
    ('环形第二段弧', 'stroke-dasharray="102.2 301.6" stroke-dashoffset="-199.4"',
     'stroke-dasharray="102.2 301.6" stroke-dashoffset="-199.4" data-donut-arc2'),
    ('图例 缓存命中值', '<span class="text-sm font-mono text-[#e0e0e0]">1.53M</span>',
     '<span class="text-sm font-mono text-[#e0e0e0]" data-cache-hit>1.53M</span>'),
    ('图例 普通输入值', '<span class="text-sm font-mono text-[#e0e0e0]">612K</span>',
     '<span class="text-sm font-mono text-[#e0e0e0]" data-cache-plain>612K</span>'),
    ('计量口径 精确值', '<span class="text-xs px-2 py-0.5 rounded bg-green-500/10 text-green-400 border border-green-500/20">精确值 1,412</span>',
     '<span class="text-xs px-2 py-0.5 rounded bg-green-500/10 text-green-400 border border-green-500/20" data-meter="exact">精确值 1,412</span>'),
    ('计量口径 估算', '<span class="text-xs px-2 py-0.5 rounded bg-yellow-500/10 text-yellow-400 border border-yellow-500/20">估算 38</span>',
     '<span class="text-xs px-2 py-0.5 rounded bg-yellow-500/10 text-yellow-400 border border-yellow-500/20" data-meter="est">估算 38</span>'),
    ('模型表挂 data-model-table', '<div class="overflow-x-auto">\n          <table class="w-full">\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">模型</th>',
     '<div class="overflow-x-auto">\n          <table class="w-full" data-model-table>\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">模型</th>'),
    ('告警列表挂 data-alert-list', '<div class="space-y-3">\n            <div class="flex items-start gap-3 p-3 rounded-lg bg-[#0d0d1a] border border-red-500/20">',
     '<div class="space-y-3" data-alert-list>\n            <div class="flex items-start gap-3 p-3 rounded-lg bg-[#0d0d1a] border border-red-500/20">'),
])

# ────────────────────────────── P3 供应商
add('p3-suppliers.html', 'suppliers', [
    (
        '添加按钮挂 data-add-supplier',
        '<button class="btn btn-primary inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">',
        '<button data-add-supplier class="btn btn-primary inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">',
    ),
    ('表格挂 data-sup-table', '<table class="w-full">\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">供应商</th>',
     '<table class="w-full" data-sup-table>\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">供应商</th>'),
    ('名称挂 data-sup-row（modelscope-prod）',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2">modelscope-prod</p>',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2" data-sup-row="modelscope-prod">modelscope-prod</p>'),
    ('名称挂 data-sup-row（moyi-ark）',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2">moyi-ark</p>',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2" data-sup-row="moyi-ark">moyi-ark</p>'),
    ('名称挂 data-sup-row（cursor-subscription）',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2">cursor-subscription</p>',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2" data-sup-row="cursor-subscription">cursor-subscription</p>'),
    ('名称挂 data-sup-row（legacy-test）',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2">legacy-test</p>',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2" data-sup-row="legacy-test">legacy-test</p>'),
    ('sensetime-cn 带熔断徽标，单独处理',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2">sensetime-cn<span class="inline-flex',
     '<p class="font-medium text-[#e0e0e0] flex items-center gap-2" data-sup-row="sensetime-cn">sensetime-cn<span class="inline-flex'),
    ('计数行挂 data-sup-count', '<div class="mt-6 flex items-center justify-center gap-2 text-sm text-[#555577]">',
     '<div class="mt-6 flex items-center justify-center gap-2 text-sm text-[#555577]" data-sup-count>'),
])

# ────────────────────────────── P4 供应商类型
add('p4-provider-types.html', 'ptypes', [
    ('模型覆盖列表挂 data-override-list', '<div class="space-y-2">\n              <div class="grid grid-cols-[1fr_120px_28px] gap-2 items-center">\n                <input class="h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0]" value="SenseChat-Vision" readonly />',
     '<div class="space-y-2" data-override-list>\n              <div class="grid grid-cols-[1fr_120px_28px] gap-2 items-center">\n                <input class="h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0]" value="SenseChat-Vision" readonly />'),
    ('添加模型覆盖挂 data-add-override', '<button class="text-xs text-[#00ffff] hover:underline">+ 添加模型覆盖</button>',
     '<button class="text-xs text-[#00ffff] hover:underline" data-add-override>+ 添加模型覆盖</button>'),
    ('删除覆盖按钮挂 data-del-override（唯一那个 × ）',
     '<button class="w-7 h-7 rounded flex items-center justify-center text-[#555577] hover:text-red-400 hover:bg-red-500/10 transition-colors">×</button>',
     '<button class="w-7 h-7 rounded flex items-center justify-center text-[#555577] hover:text-red-400 hover:bg-red-500/10 transition-colors" data-del-override aria-label="删除该模型覆盖">×</button>'),
])

# ────────────────────────────── P5 智能路由
add('p5-routing.html', 'routing', [
    ('别名列表容器挂 data-alias-list', '<div class="p-3 space-y-1">\n          <button class="w-full text-left px-4 py-3 rounded-lg border transition-colors bg-[#00ffff]/10 border-[#00ffff]/30">',
     '<div class="p-3 space-y-1" data-alias-list>\n          <button data-alias="deepseekV4Flash" class="w-full text-left px-4 py-3 rounded-lg border transition-colors bg-[#00ffff]/10 border-[#00ffff]/30">'),
    ('别名 data-alias（sense）', '<button class="w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]">\n            <div class="flex items-center justify-between">\n              <span class="text-sm font-mono text-[#e0e0e0]">sense</span>',
     '<button data-alias="sense" class="w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]">\n            <div class="flex items-center justify-between">\n              <span class="text-sm font-mono text-[#e0e0e0]">sense</span>'),
    ('别名 data-alias（Ling3Flash）', '<button class="w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]">\n            <div class="flex items-center justify-between">\n              <span class="text-sm font-mono text-[#e0e0e0]">Ling3Flash</span>',
     '<button data-alias="Ling3Flash" class="w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]">\n            <div class="flex items-center justify-between">\n              <span class="text-sm font-mono text-[#e0e0e0]">Ling3Flash</span>'),
    ('别名 data-alias（claude-sonnet）', '<button class="w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]">\n            <div class="flex items-center justify-between">\n              <span class="text-sm font-mono text-[#e0e0e0]">claude-sonnet</span>',
     '<button data-alias="claude-sonnet" class="w-full text-left px-4 py-3 rounded-lg border transition-colors border-transparent hover:bg-[#0d0d1a]">\n            <div class="flex items-center justify-between">\n              <span class="text-sm font-mono text-[#e0e0e0]">claude-sonnet</span>'),
    ('当前别名名挂 data-alias-name', '<span class="text-sm font-mono text-[#00ffff]">deepseekV4Flash</span>\n                <span class="text-xs text-[#555577]">→ 候选展开数</span>\n                <span class="text-sm font-bold text-[#e0e0e0]">3</span>',
     '<span class="text-sm font-mono text-[#00ffff]" data-alias-name>deepseekV4Flash</span>\n                <span class="text-xs text-[#555577]">→ 候选展开数</span>\n                <span class="text-sm font-bold text-[#e0e0e0]" data-bind-count>3</span>'),
    ('绑定列表挂 data-bind-list + 每项 data-bind-item', '<div class="space-y-2">\n              <div class="flex items-center gap-3 px-4 py-3 bg-[#0d0d1a] border border-[#1f1f2e] rounded-lg" draggable="true">',
     '<div class="space-y-2" data-bind-list>\n              <div class="flex items-center gap-3 px-4 py-3 bg-[#0d0d1a] border border-[#1f1f2e] rounded-lg" draggable="true" data-bind-item>'),
    ('添加绑定挂 data-add-bind', '<button class="text-xs text-[#00ffff] hover:underline">+ 添加绑定</button>',
     '<button class="text-xs text-[#00ffff] hover:underline" data-add-bind>+ 添加绑定</button>'),
])

# ────────────────────────────── P6 请求日志
add('p6-logs.html', 'logs', [
    ('时间窗挂 data-log-window + data-seg',
     '<div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1">\n'
     '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0] transition-all">今天</button>\n'
     '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">1 天</button>\n'
     '            <button class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">7 天</button>\n'
     '          </div>',
     '<div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1" data-log-window role="group" aria-label="时间范围">\n'
     '            <button data-seg="today" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0] transition-all">今天</button>\n'
     '            <button data-seg="d1" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">1 天</button>\n'
     '            <button data-seg="d7" class="px-3 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff] transition-all">7 天</button>\n'
     '          </div>'),
    ('刷新按钮挂 data-refresh-logs',
     '<button class="btn btn-primary px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">↻ 刷新</button>',
     '<button data-refresh-logs class="btn btn-primary px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">↻ 刷新</button>'),
    ('供应商输入挂 data-f="sup"', '<input class="flex-1 h-full px-3 bg-transparent text-xs text-[#e0e0e0] placeholder-[#555577] focus:outline-none" placeholder="供应商 / 模型" />',
     '<input data-f="sup" class="flex-1 h-full px-3 bg-transparent text-xs text-[#e0e0e0] placeholder-[#555577] focus:outline-none" placeholder="供应商 / 模型" />'),
    ('模型输入挂 data-f="model"', '<input class="flex-1 h-full px-3 bg-transparent text-xs text-[#e0e0e0] placeholder-[#555577] focus:outline-none" placeholder="模型" />',
     '<input data-f="model" class="flex-1 h-full px-3 bg-transparent text-xs text-[#e0e0e0] placeholder-[#555577] focus:outline-none" placeholder="模型" />'),
    ('状态下拉挂 data-pick="status"', '<div class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#8888aa] min-w-[80px]">全部</div>\n        </div>\n        <div class="flex items-center gap-2">\n          <span class="text-xs text-[#8888aa]">流式</span>',
     '<div data-pick="status" class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#8888aa] min-w-[80px]">全部</div>\n        </div>\n        <div class="flex items-center gap-2">\n          <span class="text-xs text-[#8888aa]">流式</span>'),
    ('流式下拉挂 data-pick="stream"', '<div class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#8888aa] min-w-[80px]">全部</div>\n        </div>\n        <button class="h-9 inline-flex items-center gap-1.5 px-3 rounded-lg border border-[#2a2a3e] text-xs text-[#555577] hover:text-[#e0e0e0] hover:border-[#00ffff] transition-colors">',
     '<div data-pick="stream" class="h-9 px-3 flex items-center rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#8888aa] min-w-[80px]">全部</div>\n        </div>\n        <button class="h-9 inline-flex items-center gap-1.5 px-3 rounded-lg border border-[#2a2a3e] text-xs text-[#555577] hover:text-[#e0e0e0] hover:border-[#00ffff] transition-colors">'),
    ('清除按钮挂 data-clear-filters',
     '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>\n          清除\n        </button>',
     '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>\n          清除\n        </button>'),
    ('表格挂 data-log-table', '<div class="overflow-x-auto">\n          <table class="w-full">\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">时间</th>',
     '<div class="overflow-x-auto">\n          <table class="w-full" data-log-table>\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">时间</th>'),
    ('条数副标题挂 data-log-count', '<p class="text-xs text-[#555577] mt-0.5">// 共 1,482 条 · 保留 30 天 · 正文不落库</p>',
     '<p class="text-xs text-[#555577] mt-0.5" data-log-count>// 共 1,482 条 · 保留 30 天 · 正文不落库</p>'),
    ('分页信息挂 data-page-info', '<span class="text-xs text-[#555577]">第 1 / 212 页 · 共 1,482 条</span>',
     '<span class="text-xs text-[#555577]" data-page-info>第 1 / 212 页 · 共 1,482 条</span>'),
    ('页码按钮挂 data-page-num', '<button class="px-2.5 py-1 rounded text-xs bg-[#00ffff]/10 text-[#00ffff] font-medium">1</button>',
     '<button data-page-num="1" class="px-2.5 py-1 rounded text-xs bg-[#00ffff]/10 text-[#00ffff] font-medium">1</button>'),
    ('页码 2', '<button class="px-2.5 py-1 rounded text-xs text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">2</button>',
     '<button data-page-num="2" class="px-2.5 py-1 rounded text-xs text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">2</button>'),
    ('页码 3', '<button class="px-2.5 py-1 rounded text-xs text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">3</button>',
     '<button data-page-num="3" class="px-2.5 py-1 rounded text-xs text-[#8888aa] hover:text-[#e0e0e0] hover:bg-[#1f1f2e] transition-colors">3</button>'),
])

# ────────────────────────────── P7 告警
add('p7-alerts.html', 'alerts', [
    ('头部「全部标为已读」挂 data-mark-all',
     '<button class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">全部标为已读</button>',
     '<button data-mark-all class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors" data-unread-all>全部标为已读</button>'),
    ('第二个「全部标为已读」挂 data-mark-all',
     '<button class="text-xs text-[#00ffff] hover:underline">全部标为已读</button>',
     '<button data-mark-all class="text-xs text-[#00ffff] hover:underline">全部标为已读</button>'),
    ('级别筛选挂 data-lv',
     '<button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">全部 5</button>\n'
     '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-red-400 transition-all">严重 1</button>\n'
     '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-yellow-400 transition-all">警告 2</button>\n'
     '        <button class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-blue-400 transition-all">提示 2</button>',
     '<button data-lv="all" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">全部 5</button>\n'
     '        <button data-lv="bad" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-red-400 transition-all">严重 1</button>\n'
     '        <button data-lv="warn" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-yellow-400 transition-all">警告 2</button>\n'
     '        <button data-lv="info" class="px-3 py-1.5 rounded-lg text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-blue-400 transition-all">提示 2</button>'),
])

# ────────────────────────────── P8 API Keys
add('p8-api-keys.html', 'keys', [
    ('新建按钮挂 data-add-key',
     '<button class="btn btn-primary inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">',
     '<button data-add-key class="btn btn-primary inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">'),
    ('表格挂 data-key-table', '<table class="w-full">\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">名称</th>',
     '<table class="w-full" data-key-table>\n            <thead>\n              <tr class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">\n                <th class="text-left px-5 py-3 font-medium">名称</th>'),
])

# ────────────────────────────── P9 系统配置
add('p9-config.html', 'config', [
    ('查看操作留痕挂 data-audit',
     '<button class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">查看操作留痕</button>',
     '<button data-audit class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">查看操作留痕</button>'),
    ('端口输入挂 data-port',
     '<input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0] focus:outline-none focus:border-[#00ffff]" value="39000"  />',
     '<input data-port class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0] focus:outline-none focus:border-[#00ffff]" value="39000"  />'),
    ('连接串挂 data-dsn',
     '<input class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0] focus:outline-none focus:border-[#00ffff]" value="postgres://127.0.0.1:5433/airouter"  />',
     '<input data-dsn class="w-full h-9 px-3 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs font-mono text-[#e0e0e0] focus:outline-none focus:border-[#00ffff]" value="postgres://127.0.0.1:5433/airouter"  />'),
    ('导出 JSON 挂 data-export',
     '<button class="px-3 h-8 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] hover:border-[#00ffff] transition-colors">JSON</button>',
     '<button data-export="json" class="px-3 h-8 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] hover:border-[#00ffff] transition-colors">JSON</button>'),
    ('导出 YAML 挂 data-export',
     '<button class="px-3 h-8 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] hover:border-[#00ffff] transition-colors">YAML</button>',
     '<button data-export="yaml" class="px-3 h-8 rounded-lg bg-[#0d0d1a] border border-[#2a2a3e] text-xs text-[#e0e0e0] hover:border-[#00ffff] transition-colors">YAML</button>'),
    ('导入预演挂 data-dryrun',
     '<button class="px-3 h-8 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] hover:bg-[#00ffff]/25 transition-colors">选择文件并预演</button>',
     '<button data-dryrun class="px-3 h-8 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] hover:bg-[#00ffff]/25 transition-colors">选择文件并预演</button>'),
    ('预演结果挂 data-dryrun-hint',
     '<span class="text-[11px] text-[#555577]">新增 0 · 冲突 0 · 跳过 0</span>',
     '<span class="text-[11px] text-[#555577]" data-dryrun-hint>新增 0 · 冲突 0 · 跳过 0</span>'),
])

# ────────────────────────────── P10 会话
add('p10-chat.html', 'chat', [
    ('清空会话挂 data-clear-chat',
     '<button class="px-3 py-1.5 rounded-lg text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/5 transition-colors">清空会话</button>',
     '<button data-clear-chat class="px-3 py-1.5 rounded-lg text-xs text-[#8888aa] hover:text-[#00ffff] hover:bg-[#00ffff]/5 transition-colors">清空会话</button>'),
    ('消息流挂 data-chat-feed', '<div class="flex-1 overflow-y-auto px-6 py-6 space-y-6">',
     '<div class="flex-1 overflow-y-auto px-6 py-6 space-y-6" data-chat-feed>'),
    ('输入框挂 data-chat-input',
     '<textarea class="w-full h-20 px-3 py-2.5 bg-transparent text-sm text-[#e0e0e0] placeholder-[#555577] resize-none focus:outline-none" placeholder="输入消息，粘贴图片可直接发送…"></textarea>',
     '<textarea data-chat-input class="w-full h-20 px-3 py-2.5 bg-transparent text-sm text-[#e0e0e0] placeholder-[#555577] resize-none focus:outline-none" placeholder="输入消息，粘贴图片可直接发送…"></textarea>'),
    ('发送按钮挂 data-chat-send',
     '<button class="px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] font-medium hover:bg-[#00ffff]/25 transition-colors">发送</button>',
     '<button data-chat-send class="px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] font-medium hover:bg-[#00ffff]/25 transition-colors">发送</button>'),
    ('协议切换挂 data-proto-seg',
     '<div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1">\n              <button class="flex-1 px-2 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">OpenAI</button>\n              <button class="flex-1 px-2 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff]">Anthropic</button>\n            </div>',
     '<div class="flex items-center gap-1 bg-[#0d0d1a] rounded-lg border border-[#2a2a3e] p-1" data-proto-seg role="group" aria-label="协议">\n              <button data-seg="openai" class="flex-1 px-2 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] bg-[#1f1f2e] text-[#e0e0e0]">OpenAI</button>\n              <button data-seg="anthropic" class="flex-1 px-2 py-1.5 rounded text-[10px] font-medium uppercase tracking-[0.15em] text-[#8888aa] hover:text-[#00ffff]">Anthropic</button>\n            </div>'),
    ('端点提示挂 data-proto-endpoint',
     '<p class="text-[11px] text-[#00ffff] font-mono mt-2">/v1/chat/completions</p>',
     '<p class="text-[11px] text-[#00ffff] font-mono mt-2" data-proto-endpoint>/v1/chat/completions</p>'),
    ('Temperature 值挂 data-range-label',
     '<span class="text-xs font-mono text-[#00ffff]">0.7</span>\n            </div>\n            <div class="h-1.5 rounded-full bg-[#0d0d1a] overflow-hidden"><div class="h-full bg-[#00ffff] rounded-full" style="width:70%"></div></div>',
     '<span class="text-xs font-mono text-[#00ffff]" data-range-label>0.7</span>\n            </div>\n            <div class="h-1.5 rounded-full bg-[#0d0d1a] overflow-hidden" data-range="temp"><div class="h-full bg-[#00ffff] rounded-full" style="width:70%"></div></div>'),
    ('流式开关挂 data-toggle-stream',
     '<div class="flex items-center justify-between">\n            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">流式输出</p>\n            <span class="w-9 h-5 rounded-full bg-[#00ffff]/25 border border-[#00ffff]/50 relative flex items-center px-0.5 justify-end"><span class="w-3.5 h-3.5 rounded-full bg-[#00ffff]"></span></span>',
     '<div class="flex items-center justify-between">\n            <p class="text-[10px] text-[#8888aa] uppercase tracking-[0.15em]">流式输出</p>\n            <span data-toggle-stream data-on="1" role="switch" aria-checked="true" tabindex="0" class="w-9 h-5 rounded-full bg-[#00ffff]/25 border border-[#00ffff]/50 relative flex items-center px-0.5 justify-end cursor-pointer"><span class="w-3.5 h-3.5 rounded-full bg-[#00ffff]"></span></span>'),
])

# ────────────────────────────── P11 模型目录
add('p11-catalog.html', 'catalog', [
    ('刷新按钮挂 data-refresh-catalog',
     '<button class="btn btn-primary px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">↻ 刷新</button>',
     '<button data-refresh-catalog class="btn btn-primary px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-[#00ffff] text-xs font-medium uppercase tracking-[0.1em] hover:bg-[#00ffff]/25 transition-all">↻ 刷新</button>'),
    ('立即刷新挂 data-refresh-catalog',
     '<button class="px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] hover:bg-[#00ffff]/25 transition-colors">立即刷新</button>',
     '<button data-refresh-catalog class="px-3 py-1.5 rounded-lg bg-[#00ffff]/15 border border-[#00ffff] text-xs text-[#00ffff] hover:bg-[#00ffff]/25 transition-colors">立即刷新</button>'),
    ('上次刷新挂 data-last-refresh', '<p class="text-sm text-[#e0e0e0]">上次刷新 12:12 · 成功</p>',
     '<p class="text-sm text-[#e0e0e0]" data-last-refresh>上次刷新 12:12 · 成功</p>'),
    ('下次刷新挂 data-next-refresh', '<span class="text-xs text-[#555577]">下次 18:12</span>',
     '<span class="text-xs text-[#555577]" data-next-refresh>下次 18:12</span>'),
    ('正文容器挂 data-catalog-body', '      <div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow">\n        <div class="flex items-center justify-between px-5 py-4 border-b border-[#1f1f2e]">\n          <div>\n            <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">modelscope-prod</h3>',
     '      <div class="bg-[#13131a] rounded-lg border border-[#1f1f2e] neon-glow" data-catalog-body>\n        <div class="flex items-center justify-between px-5 py-4 border-b border-[#1f1f2e]">\n          <div>\n            <h3 class="text-sm uppercase tracking-[0.15em] text-[#e0e0e0]">modelscope-prod</h3>'),
    ('冲突徽标挂 data-conflict', '<span class="text-[11px] text-yellow-400">冲突 · 需复核</span>',
     '<span class="text-[11px] text-yellow-400" data-conflict="deepseek-v4-flash" style="cursor:pointer;text-decoration:underline">冲突 · 需复核</span>'),
])

# ────────────────────────────── P12 插件
add('p12-plugins.html', 'plugins', [
    ('查看清单规范挂 data-manifest',
     '<button class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">查看清单规范</button>',
     '<button data-manifest class="text-xs text-[#8888aa] hover:text-[#00ffff] transition-colors">查看清单规范</button>'),
])


def inject_head(html):
    """在 </head> 前补 CSS 与脚本（幂等）"""
    if 'assets/proto.css' not in html:
        html = html.replace('</head>', CSS + '</head>', 1)
    if 'assets/proto.pages2.js' not in html:
        html = html.replace('</body>', SCRIPTS + '</body>', 1)
    return html


def inject_page_attr(html, page):
    if 'data-page=' in html.split('<body', 1)[1][:200]:
        return html
    return re.sub(r'<body class="antialiased"[^>]*>', f'<body class="antialiased" data-page="{page}">', html, count=1)


def main():
    report = []
    for fname, (page, edits) in PAGES.items():
        path = PROTO / fname
        if not path.exists():
            report.append((fname, 'MISSING', 0))
            continue
        src = path.read_text(encoding='utf-8')
        orig = src
        applied, skipped = 0, []

        for label, old, new in edits:
            if new in src and old not in src:
                skipped.append(label + '（已应用）')
                continue
            if old in src:
                # 只替换第一次，避免误伤同类元素
                src = src.replace(old, new, 1)
                applied += 1
            else:
                skipped.append(label + '（未匹配）')

        src = inject_page_attr(src, page)
        src = inject_head(src)

        if src != orig:
            path.write_text(src, encoding='utf-8')
        report.append((fname, 'OK' if not skipped else 'PARTIAL', applied, skipped))

    print('=== 钩子注入 ===')
    bad = 0
    for row in report:
        if row[1] == 'MISSING':
            print(f'  X  {row[0]}  文件不存在')
            bad += 1
        elif row[1] == 'OK':
            print(f'  OK {row[0]}  {row[2]} 处')
        else:
            print(f'  ~  {row[0]}  {row[2]} 处，{len(row[3])} 处未匹配:')
            for s in row[3]:
                print(f'       - {s}')
            bad += 1
    print()
    if bad:
        print(f'✗ {bad} 个文件需要人工确认')
        return 1
    print('✓ 全部注入完成')
    return 0


if __name__ == '__main__':
    sys.exit(main())
