<script setup lang="ts">
/**
 * 非原生复选框。
 *
 * ── 为什么不能只给原生 checkbox 加样式 ──
 * `accent-color` 在多数浏览器里只改"勾选时的填充色"，
 * 方框的**形状、边框粗细、勾的笔画、禁用态**仍由系统绘制：
 * Windows 上是 13px 的直角小方块配 1px 灰边，和本站的等宽字体、
 * 2px 圆角、青色描边完全不是一套语言。在暗色下它还常带白底。
 *
 * 所以自绘标记，但**保留原生 input**（`opacity:0` 覆盖在上面）：
 *   · 保留它 = 保留表单语义、`:checked` 伪类、原生键盘行为、
 *     屏幕阅读器的"复选框，已选中"播报、以及 label 点击关联
 *   · 自绘它 = 外观完全可控
 * 这条路比 `role="checkbox"` + `tabindex` 更稳：后者要自己补
 * Space 键处理、aria-checked 同步、label 关联三件事，且容易漏。
 *
 * ── 勾选动画为什么用 stroke-dashoffset 而不是缩放入场 ──
 * 缩放（`scale(0) → 1`）在 12px 尺寸上会有一帧糊成点的中间态；
 * 描边逐步画出更像"落笔勾上"，且不受尺寸影响。
 */
import { computed, useId } from 'vue';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    label?: string;
    disabled?: boolean;
  }>(),
  { disabled: false },
);

const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();

/** 让 `<label for>` 与 input 正确关联；不传 label 时也要有可访问名 */
const uid = useId();
const inputId = `cb-${uid}`;

const checked = computed(() => props.modelValue);

function onChange(e: Event): void {
  emit('update:modelValue', (e.target as HTMLInputElement).checked);
}
</script>

<template>
  <label class="cb" :class="{ 'is-disabled': disabled }" :for="inputId">
    <!--
      原生 input 用 absolute + opacity:0 覆盖在标记上，而不是 display:none。
      display:none 会让它脱离焦点序列 —— 键盘就 Tab 不到，这是最常被做错的点。
    -->
    <input
      :id="inputId"
      class="cb__native"
      type="checkbox"
      :checked="checked"
      :disabled="disabled"
      @change="onChange"
    />
    <span class="cb__box" aria-hidden="true">
      <svg class="cb__tick" viewBox="0 0 12 12" width="10" height="10" fill="none"
           stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2.2 6.3l2.5 2.5L9.8 3.6" />
      </svg>
    </span>
    <span v-if="label || $slots.default" class="cb__label">
      <slot>{{ label }}</slot>
    </span>
  </label>
</template>

<style scoped>
.cb {
  position: relative;
  display: inline-flex;
  align-items: flex-start;
  gap: var(--s-4);
  cursor: pointer;
  user-select: none;
  font-size: var(--t-sm);
  color: var(--fg-2);
  line-height: 1.45;
}

.cb.is-disabled { cursor: not-allowed; opacity: .55; }

/**
 * 覆盖整块 label 的点击热区：input 本身只有 14px，直接点很难命中。
 * 用 `inset: 0` 让它铺满 label，于是"点文字"也会触发 —— 这正是
 * 原生 `<label>` 的行为，只是这里显式做出来。
 */
.cb__native {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: inherit;
  /* z-index 抬到标记之上，保证点击落在 input 上（录音式的双触发问题） */
  z-index: 1;
}

.cb__box {
  flex: none;
  position: relative;
  width: 14px;
  height: 14px;
  /* 与文字首行基线对齐：14px 的框 + 14px 行高，减去边框后约 2px 偏移 */
  margin-top: 2px;
  border: 1px solid var(--border-light);
  border-radius: var(--r-xs);
  background: var(--elevated);
  color: var(--bg);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease);
}

.cb:hover .cb__box { border-color: var(--neon); }

/* 勾选态：填充主色，勾用背景色反白，保证任何主题下都有对比 */
.cb__native:checked + .cb__box {
  background: var(--neon);
  border-color: var(--neon);
  color: var(--bg);
}

/**
 * 焦点环画在自绘框上，不用原生 outline。
 * 原生 outline 会画在那个 opacity:0 的 input 位置上（正好重合，看着还行），
 * 但它跟随的是 input 的盒模型，将来改尺寸就会错位；直接画在 `.cb__box`
 * 上更可控。`:focus-visible` 保证鼠标点击不出现环。
 */
.cb__native:focus-visible + .cb__box {
  outline: 2px solid var(--neon);
  outline-offset: 2px;
}

/**
 * 勾的描边动画：未选中时 dashoffset 等于路径长度（完全隐藏），
 * 选中时归零（画出）。路径长约 15.6，取 16 足够覆盖。
 */
.cb__tick {
  stroke-dasharray: 16;
  stroke-dashoffset: 16;
  transition: stroke-dashoffset 140ms var(--ease);
}
.cb__native:checked + .cb__box .cb__tick { stroke-dashoffset: 0; }

.cb__label { flex: 1; min-width: 0; }

/**
 * 减少动效偏好：勾选直接出现，不做描边动画。
 * 这不是可选优化 —— 前庭功能敏感的使用者会被这类动画影响。
 */
@media (prefers-reduced-motion: reduce) {
  .cb__tick { transition: none; }
  .cb__box { transition: none; }
}
</style>
