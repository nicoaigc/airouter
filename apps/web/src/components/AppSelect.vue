<script setup lang="ts">
/**
 * 非原生下拉选择。
 *
 * ── 为什么不能用原生 `<select>` ──
 * 原生 select 的**选项弹层由操作系统渲染**，CSS 完全够不到：
 * 暗色主题下点开是一片系统白底、亮色下是一套系统蓝高亮，
 * 与页面语言（等宽字体、青色描边、无圆角阴影）完全不搭。
 * 可以给 select 本体加样式，但那只是"外壳变好看了，弹层还是原生的"。
 *
 * 所以自绘：一个 button 当触发器 + 一个浮层列表。
 * 代价是必须自己实现原生 select 免费给的那些行为 —— 下面逐条补齐。
 *
 * ── 补齐的行为清单（缺一条就是可用性退化）──
 *   · 键盘：↑↓ 移动、Enter/Space 选中、Esc 关闭、Home/End 跳首尾
 *   · 关闭后焦点回到触发器（否则焦点丢到 body，Tab 会从头开始）
 *   · 点外部关闭
 *   · 打开时高亮当前项并滚动到可视区
 *   · `role="listbox"` + `aria-selected` + `aria-activedescendant`：
 *     屏幕阅读器要能读出"这是第几项、共几项"
 *
 * ── 为什么用 `aria-activedescendant` 而不是让选项自己获得焦点 ──
 * 后者每次移动都要 `focus()`，在关闭浮层时焦点会落到已移除的节点上，
 * 浏览器把它退回到 body —— 这正是"键盘操作到一半焦点消失"的经典 bug。
 * activedescendant 让焦点始终留在触发器上，只有高亮在动。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch, useId } from 'vue';

export interface SelectOption {
  value: string;
  label: string;
  /** 禁用项：显示但不可选，用于"当前不可用"的选项 */
  disabled?: boolean;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: SelectOption[];
    /** 无选中值时显示的灰字 */
    placeholder?: string;
    disabled?: boolean;
    /** 窄场景下的紧凑高度 */
    size?: 'md' | 'sm';
    ariaLabel?: string;
  }>(),
  { placeholder: '请选择', disabled: false, size: 'md' },
);

const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const open = ref(false);
/** 键盘移动时的高亮索引；-1 表示没有（此时显示选中项） */
const activeIndex = ref(-1);
const triggerEl = ref<HTMLButtonElement | null>(null);
const listEl = ref<HTMLElement | null>(null);
const rootEl = ref<HTMLElement | null>(null);

/** 每个实例独立 id 前缀，避免多个下拉的 id 冲突（aria 关联全靠它） */
const uid = useId();
const listId = `sel-list-${uid}`;
const optionId = (i: number) => `sel-opt-${uid}-${i}`;

const selectedIndex = computed(() => props.options.findIndex((o) => o.value === props.modelValue));
const selected = computed(() => (selectedIndex.value >= 0 ? props.options[selectedIndex.value] : null));
const displayText = computed(() => selected.value?.label ?? props.placeholder);

/** 首个可选索引；全禁用时返回 -1 */
function firstEnabled(from: number, step: 1 | -1): number {
  const n = props.options.length;
  if (n === 0) return -1;
  let i = from;
  for (let k = 0; k < n; k += 1) {
    i = (i + step + n) % n;
    if (!props.options[i]?.disabled) return i;
  }
  return -1;
}

function openList(): void {
  if (props.disabled || open.value) return;
  open.value = true;
  /**
   * 打开时高亮当前项（而不是第一项）：使用者多半是想确认或微调，
   * 从当前位置开始按 ↓ 更符合预期。
   */
  activeIndex.value = selectedIndex.value >= 0
    ? selectedIndex.value
    : firstEnabled(-1, 1);
  void nextTick(() => scrollActiveIntoView());
}

function closeList(refocus = true): void {
  open.value = false;
  activeIndex.value = -1;
  /* 焦点必须回到触发器：否则 Tab 序列从文档开头重来 */
  if (refocus) triggerEl.value?.focus();
}

/**
 * 选中必须用 `pointerdown` 而不是 `click`。
 *
 * ── 用 click 会踩到的竞态 ──
 * 点击选项时的事件顺序是：
 *   1. `pointerdown` → 文档级捕获监听器判定"在容器内"，不关
 *   2. `click` → `choose()` → `open=false`
 *   3. Vue 同步把浮层从 DOM 移除
 *   4. 但**鼠标仍停在原位**，而那个位置现在正好是触发器按钮 ——
 *      浏览器把这次 click 的默认行为继续派发到新出现的元素上
 *   5. 触发器的 `@click` 看到 `open===false`，于是**重新打开**
 *
 * 表现就是"选了之后浮层不关、还闪一下"，而且只在
 * 选项列表与触发器位置重叠时出现（下拉本来就在触发器正下方，所以必然重叠）。
 *
 * `pointerdown` 发生在元素被移除之前，一次事件完成全部动作：
 * 选中 + 关闭，不再有第二次点击落到触发器上。
 * 键盘（Enter/Space）走 `onKeydown` 里的 `choose`，不受影响。
 */
function onOptionPointerDown(e: PointerEvent, index: number): void {
  /* 阻止默认行为：避免 `pointerdown` 之后的 click 继续派发 */
  e.preventDefault();
  e.stopPropagation();
  choose(index);
}

function choose(index: number): void {
  const opt = props.options[index];
  if (!opt || opt.disabled) return;
  emit('update:modelValue', opt.value);
  closeList();
}

function move(delta: 1 | -1): void {
  /**
   * 没有高亮时（刚打开但当前值不在列表里）：
   *   ↓ 从第 0 项往后找第一个可选；↑ 从末尾往前找
   * 有高亮时从它本身出发，`firstEnabled` 内部会先加 step 再判断，
   * 所以不会停在原地。
   */
  const target = activeIndex.value < 0
    ? (delta === 1 ? firstEnabled(-1, 1) : firstEnabled(0, -1))
    : firstEnabled(activeIndex.value, delta);
  if (target >= 0) {
    activeIndex.value = target;
    scrollActiveIntoView();
  }
}

function jumpTo(where: 'home' | 'end'): void {
  const target = where === 'home' ? firstEnabled(-1, 1) : firstEnabled(0, -1);
  if (target >= 0) {
    activeIndex.value = target;
    scrollActiveIntoView();
  }
}

/** 高亮项滚进可视区：列表可能比 8 项还长（日志筛选就不少） */
function scrollActiveIntoView(): void {
  const list = listEl.value;
  const i = activeIndex.value;
  if (!list || i < 0) return;
  const el = list.querySelector<HTMLElement>(`[data-idx="${i}"]`);
  el?.scrollIntoView({ block: 'nearest' });
}

function onKeydown(e: KeyboardEvent): void {
  if (props.disabled) return;
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      if (!open.value) openList();
      else move(1);
      break;
    case 'ArrowUp':
      e.preventDefault();
      if (!open.value) openList();
      else move(-1);
      break;
    case 'Home':
      if (open.value) { e.preventDefault(); jumpTo('home'); }
      break;
    case 'End':
      if (open.value) { e.preventDefault(); jumpTo('end'); }
      break;
    case 'Enter':
    case ' ':
      e.preventDefault();
      if (!open.value) openList();
      else if (activeIndex.value >= 0) choose(activeIndex.value);
      break;
    case 'Escape':
      if (open.value) { e.preventDefault(); closeList(); }
      break;
    case 'Tab':
      /* Tab 离开时不抢焦点，让它自然移到下一个控件 */
      if (open.value) closeList(false);
      break;
  }
}

/** 点外部关闭。用 mousedown 而不是 click：click 会在选项已被移除后触发 */
function onDocPointerDown(e: PointerEvent): void {
  if (!open.value) return;
  const root = rootEl.value;
  if (root && !root.contains(e.target as Node)) closeList(false);
}

watch(open, (v) => {
  if (v) document.addEventListener('pointerdown', onDocPointerDown, true);
  else document.removeEventListener('pointerdown', onDocPointerDown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown, true);
});
</script>

<template>
  <div ref="rootEl" class="sel" :class="[`sel--${size}`, { 'is-open': open, 'is-disabled': disabled }]">
    <button
      ref="triggerEl"
      type="button"
      class="sel__trigger"
      role="combobox"
      :aria-expanded="open"
      :aria-controls="listId"
      aria-haspopup="listbox"
      :aria-label="ariaLabel"
      :aria-activedescendant="open && activeIndex >= 0 ? optionId(activeIndex) : undefined"
      :disabled="disabled"
      @click="open ? closeList() : openList()"
      @keydown="onKeydown"
    >
      <span class="sel__text" :class="{ 'is-placeholder': !selected }">{{ displayText }}</span>
      <span class="sel__caret" aria-hidden="true">
        <svg viewBox="0 0 10 6" width="9" height="6" fill="none" stroke="currentColor" stroke-width="1.4">
          <path d="M1 1l4 4 4-4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
    </button>

    <!--
      浮层用 absolute 而不是 teleport 到 body：
      本应用的抽屉/弹框都是自己的 z-index 层，teleport 会脱离父级层叠上下文，
      在抽屉里打开时可能被遮罩盖住。绝对定位在父级内，层级跟随父级。
    -->
    <ul v-if="open" :id="listId" ref="listEl" class="sel__list" role="listbox" :aria-label="ariaLabel">
      <li
        v-for="(opt, i) in options"
        :key="opt.value"
        :id="optionId(i)"
        :data-idx="i"
        class="sel__opt"
        :class="{ 'is-active': i === activeIndex, 'is-selected': opt.value === modelValue, 'is-disabled': opt.disabled }"
        role="option"
        :aria-selected="opt.value === modelValue"
        :aria-disabled="opt.disabled || undefined"
        @mouseenter="!opt.disabled && (activeIndex = i)"
        @pointerdown="onOptionPointerDown($event, i)"
      >
        <span class="sel__opt-label">{{ opt.label }}</span>
        <span v-if="opt.value === modelValue" class="sel__check" aria-hidden="true">
          <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M2 6.2l2.6 2.6L10 3.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
/**
 * 尺寸与 `.input` 对齐（32px / 30px），否则和旁边的输入框并排会高低不齐 ——
 * 这是"换了组件反而更难看"的常见原因。
 */
.sel {
  position: relative;
  display: inline-block;
  min-width: 0;
}

.sel__trigger {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  width: 100%;
  height: 34px;
  padding: 0 var(--s-4);
  border: 1px solid var(--border-light);
  border-radius: var(--r-md);
  background: var(--elevated);
  color: var(--fg);
  font-family: inherit;
  font-size: var(--t-sm);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--dur) var(--ease), background var(--dur) var(--ease);
}

.sel--sm .sel__trigger { height: 30px; }

.sel__trigger:hover:not(:disabled) { border-color: var(--fg-3); }
.sel.is-open .sel__trigger { border-color: var(--neon); }
.sel__trigger:focus-visible { outline: 2px solid var(--neon); outline-offset: -1px; }
.sel__trigger:disabled { cursor: not-allowed; opacity: .55; }

.sel__text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sel__text.is-placeholder { color: var(--fg-3); }

.sel__caret {
  flex: none;
  display: inline-flex;
  color: var(--fg-3);
  transition: transform var(--dur) var(--ease), color var(--dur) var(--ease);
}
.sel.is-open .sel__caret { transform: rotate(180deg); color: var(--neon); }

/**
 * 浮层宽度：跟随触发器但不窄于内容。
 *
 * 筛选条里的触发器可能只有 59px（"全部"两个字），而选项是 "429"/"503"
 * 这种等宽数字 —— 同宽会把选项挤到几乎没有内边距。`min-width: max-content`
 * 让浮层至少能容下最长的选项，再靠 `max-width` 防止长标签（模型全名）失控。
 */
.sel__list {
  position: absolute;
  z-index: 60;
  top: calc(100% + 4px);
  left: 0;
  min-width: 100%;
  width: max-content;
  max-width: 320px;
  max-height: 240px;
  overflow-y: auto;
  margin: 0;
  padding: var(--s-2);
  list-style: none;
  /**
   * 描边比卡片高一档（--fg-3 而不是 --border-light）。
   *
   * 真机亮色下最初用 --border-light(#d0d0e0)，浮层贴在白色表格上方时
   * 那条边几乎看不见，选项和下面的表格行糊成一片 —— 分不清哪里是弹层。
   * 浮层是**覆盖在内容之上**的临时层，它的边界必须比平级的卡片更重，
   * 否则"浮"的感觉就不存在。
   */
  border: 1px solid var(--fg-3);
  border-radius: var(--r-md);
  background: var(--card);
  box-shadow: 0 10px 28px rgba(0, 0, 0, .38);
}

/**
 * 亮底上的阴影要更实、更小：大范围半透明黑在白色上会灰成一圈。
 * 同 `.nav-item` 那处，整条选择器必须包在 `:global()` 里 ——
 * 只包前半段的话后半段仍会被追加 `[data-v-xxx]`，特异性反而不够。
 */
:global([data-theme="light"] .sel__list) {
  box-shadow: 0 6px 18px rgba(20, 20, 40, .16);
  /* 纯白浮层叠在白卡片上，单靠外部阴影仍偏弱，用纯白盖住下面的边框线 */
  background: #ffffff;
}

.sel__opt {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  padding: var(--s-3) var(--s-4);
  border-radius: var(--r-xs);
  font-size: var(--t-sm);
  color: var(--fg-2);
  cursor: pointer;
  transition: background var(--dur) var(--ease), color var(--dur) var(--ease);
}

/* 高亮与选中是两件事：高亮跟键盘/鼠标走，选中是持久状态 */
.sel__opt.is-active { background: var(--wash-2); color: var(--fg); }
.sel__opt.is-selected { color: var(--neon); }
.sel__opt.is-disabled { color: var(--fg-4); cursor: not-allowed; }
.sel__opt.is-disabled.is-active { background: transparent; }

.sel__opt-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sel__check { flex: none; display: inline-flex; }
</style>
