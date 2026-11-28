<script setup lang="ts">
/**
 * 非原生文件选择。
 *
 * ── 为什么必须自绘 ──
 * `<input type="file">` 的内部结构（"选择文件"按钮 + "未选择任何文件"文字）
 * 是**浏览器内置控件**，CSS 只能调按钮的 background/color，
 * 改不了它的边框、字体、布局。在暗色主题下那块按钮永远是系统浅灰，
 * 和本站的青色描边完全不搭。
 *
 * ── 做法：隐形 input + 自绘外壳 ──
 * 原生 input 用 `.file` 类压成 1×1 透明（仍可被点击与 Tab），
 * 外层由本组件画出按钮、文件名、清除动作。点击外壳时
 * `input.click()` 打开系统文件对话框 —— 这是唯一能触发它的方式，
 * 不能自己实现（安全限制）。
 *
 * ── 为什么保留原生 input 而不是彻底替换 ──
 * 文件对象的产生只能来自原生控件（含拖放，那是另一条路径）。
 * 保留它同时得到：`accept` 过滤、多选、键盘可达、屏幕阅读器播报。
 */
import { computed, ref, useId } from 'vue';

const props = withDefaults(
  defineProps<{
    /** 选中文件的文件名；空字符串表示未选 */
    fileName?: string;
    accept?: string;
    disabled?: boolean;
    /** 选择按钮文字 */
    buttonText?: string;
    placeholder?: string;
  }>(),
  { fileName: '', accept: '', disabled: false, buttonText: '选择文件', placeholder: '未选择任何文件' },
);

const emit = defineEmits<{ change: [file: File] }>();

const uid = useId();
const inputId = `file-${uid}`;
const inputEl = ref<HTMLInputElement | null>(null);

const hasFile = computed(() => props.fileName.length > 0);

function pick(): void {
  if (props.disabled) return;
  inputEl.value?.click();
}

function onInput(e: Event): void {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) emit('change', file);
  /**
   * 清空 value：选同一个文件第二次不会触发 change
   * （浏览器认为值没变）。不清空的话"重新选同一个文件"会静默无反应。
   */
  input.value = '';
}

function clear(e: Event): void {
  e.stopPropagation();
  if (props.disabled) return;
  emit('change', undefined as unknown as File);
}
</script>

<template>
  <div class="filepick" :class="{ 'is-disabled': disabled }">
    <input
      :id="inputId"
      ref="inputEl"
      class="file"
      type="file"
      :accept="accept || undefined"
      :disabled="disabled"
      @change="onInput"
    />
    <button
      type="button"
      class="filepick__btn"
      :disabled="disabled"
      :aria-describedby="`${inputId}-name`"
      @click="pick"
    >
      <svg class="filepick__icon" viewBox="0 0 14 14" width="12" height="12" fill="none"
           stroke="currentColor" stroke-width="1.4" aria-hidden="true">
        <path d="M7 9.5V2m0 0L4.2 4.8M7 2l2.8 2.8" stroke-linecap="round" stroke-linejoin="round" />
        <path d="M2 9v2.5A.5.5 0 0 0 2.5 12h9a.5.5 0 0 0 .5-.5V9" stroke-linecap="round" />
      </svg>
      {{ buttonText }}
    </button>
    <span :id="`${inputId}-name`" class="filepick__name" :class="{ 'is-empty': !hasFile }">
      {{ hasFile ? fileName : placeholder }}
    </span>
    <button
      v-if="hasFile && !disabled"
      type="button"
      class="filepick__clear"
      aria-label="清除已选文件"
      @click="clear"
    >
      <svg viewBox="0 0 10 10" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke-linecap="round" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.filepick {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  min-width: 0;
}

.filepick.is-disabled { opacity: .55; }

.filepick__btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--s-3);
  height: 32px;
  padding: 0 var(--s-5);
  border: 1px solid var(--border-light);
  border-radius: var(--r-md);
  background: var(--elevated);
  color: var(--fg);
  font-family: inherit;
  font-size: var(--t-sm);
  cursor: pointer;
  transition: border-color var(--dur) var(--ease), color var(--dur) var(--ease),
    background var(--dur) var(--ease);
}

.filepick__btn:hover:not(:disabled) {
  border-color: var(--neon);
  color: var(--neon);
  background: var(--wash-1);
}

.filepick__btn:focus-visible {
  outline: 2px solid var(--neon);
  outline-offset: -1px;
}

.filepick__btn:disabled { cursor: not-allowed; }

.filepick__icon { flex: none; }

.filepick__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--t-sm);
  color: var(--fg-2);
}

.filepick__name.is-empty { color: var(--fg-3); }

.filepick__clear {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--r-xs);
  background: transparent;
  color: var(--fg-3);
  cursor: pointer;
  transition: color var(--dur) var(--ease), background var(--dur) var(--ease);
}

.filepick__clear:hover { color: var(--bad); background: var(--elevated); }
.filepick__clear:focus-visible { outline: 2px solid var(--neon); outline-offset: 1px; }
</style>
