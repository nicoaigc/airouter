<script setup lang="ts">
/**
 * 通用按钮。
 *
 * 变体只有四种，且语义明确：
 *   primary   —— 主操作（保存 / 创建），一屏最多一个
 *   ghost     —— 次要操作（取消 / 返回）
 *   danger    —— 破坏性操作（删除），必须配确认
 *   subtle    —— 行内轻操作（启用 / 停用）
 *
 * 为什么不用 Tailwind 类名字符串传参：那样每个调用点都能写出不同的
 * 组合，最终视觉一致性靠自觉维持。这里把变体收敛成枚举，
 * 想加新样式就得改这个文件，改动是显式的。
 */
type Variant = 'primary' | 'ghost' | 'danger' | 'subtle';

withDefaults(defineProps<{
  variant?: Variant;
  disabled?: boolean;
  /** 加载中：禁用并显示进度，防止重复提交 */
  loading?: boolean;
  type?: 'button' | 'submit';
}>(), {
  variant: 'ghost',
  disabled: false,
  loading: false,
  type: 'button',
});

defineEmits<{ click: [] }>();
</script>

<template>
  <button
    :type="type"
    :class="['btn', `btn--${variant}`, { 'is-loading': loading }]"
    :disabled="disabled || loading"
    :aria-busy="loading || undefined"
    @click="$emit('click')"
  >
    <span v-if="loading" class="btn__spinner" aria-hidden="true"></span>
    <slot />
  </button>
</template>

<style scoped>
.btn {
  display: inline-flex;
  align-items: center;
  gap: var(--s-3);
  height: 32px;
  padding: 0 var(--s-5);
  border-radius: var(--r-md);
  border: 1px solid var(--border-light);
  background: transparent;
  color: var(--fg);
  font-family: inherit;
  font-size: var(--t-sm);
  cursor: pointer;
  transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease), color var(--dur) var(--ease);
  white-space: nowrap;
}

/* 焦点必须可见：暗色界面下按 Tab 找不到焦点是最常见的可达性缺陷 */
.btn:focus-visible {
  outline: 2px solid var(--neon);
  outline-offset: 2px;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn--primary {
  background: color-mix(in srgb, var(--neon) 14%, transparent);
  border-color: color-mix(in srgb, var(--neon) 55%, transparent);
  color: var(--neon);
}
.btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--neon) 22%, transparent);
}

.btn--ghost:hover:not(:disabled) {
  border-color: var(--border-light);
  background: var(--elevated);
}

.btn--danger {
  border-color: color-mix(in srgb, var(--bad) 45%, transparent);
  color: var(--bad);
}
.btn--danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--bad) 12%, transparent);
}

.btn--subtle {
  height: 26px;
  padding: 0 var(--s-4);
  font-size: var(--t-sm);
  border-color: transparent;
  color: var(--fg-2);
}
.btn--subtle:hover:not(:disabled) {
  color: var(--fg);
  background: var(--elevated);
}

.btn__spinner {
  width: 10px;
  height: 10px;
  border: 1.5px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* 尊重系统的减少动效偏好 */
@media (prefers-reduced-motion: reduce) {
  .btn__spinner { animation-duration: 2s; }
  .btn { transition: none; }
}
</style>
