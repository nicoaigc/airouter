<script setup lang="ts">
/**
 * 全局提示条与确认框。
 *
 * 挂在 App 根部一次，页面通过 ui.ts 的 toast()/confirm() 调用。
 * 这样做的好处：提示与确认的样式、层级、可达性只维护一处，
 * 不会出现"某个页面的删除确认框长得不一样"。
 */
import { confirmBox, resolveConfirm, toasts } from '../state/ui';
import AppButton from './AppButton.vue';
</script>

<template>
  <!-- 提示条：live region 让读屏能播报，但不打断当前朗读 -->
  <div class="toasts" role="status" aria-live="polite">
    <div
      v-for="t in toasts"
      :key="t.id"
      :class="['toast', `toast--${t.kind}`]"
    >
      <span class="toast__dot" aria-hidden="true"></span>
      <span class="toast__text">{{ t.text }}</span>
    </div>
  </div>

  <!-- 确认框 -->
  <div v-if="confirmBox.open" class="overlay" @click.self="resolveConfirm(false)">
    <div
      class="dialog"
      role="alertdialog"
      aria-modal="true"
      :aria-label="confirmBox.title"
      @keydown.esc="resolveConfirm(false)"
    >
      <h2 class="dialog__title">{{ confirmBox.title }}</h2>
      <p v-if="confirmBox.detail" class="dialog__detail">{{ confirmBox.detail }}</p>
      <div class="dialog__actions">
        <AppButton variant="ghost" @click="resolveConfirm(false)">
          {{ confirmBox.cancelText ?? '取消' }}
        </AppButton>
        <AppButton
          :variant="confirmBox.danger ? 'danger' : 'primary'"
          @click="resolveConfirm(true)"
        >
          {{ confirmBox.confirmText ?? '确认' }}
        </AppButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.toasts {
  position: fixed;
  right: var(--s-8);
  bottom: var(--s-8);
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  z-index: 100;
  pointer-events: none;
}

.toast {
  display: flex;
  align-items: flex-start;
  gap: var(--s-4);
  max-width: 420px;
  padding: var(--s-4) var(--s-6);
  border-radius: var(--r-md);
  border: 1px solid var(--border-light);
  background: var(--raised);
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.4);
  font-size: var(--t-sm);
  animation: slide-in 160ms var(--ease);
  pointer-events: auto;
}

.toast__dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-top: 6px;
}

.toast--ok { border-color: color-mix(in srgb, var(--ok) 40%, transparent); }
.toast--ok .toast__dot { background: var(--ok); }
.toast--bad { border-color: color-mix(in srgb, var(--bad) 40%, transparent); }
.toast--bad .toast__dot { background: var(--bad); }
.toast--info .toast__dot { background: var(--neon); }

.toast__text { color: var(--fg); line-height: 1.5; word-break: break-word; }

.overlay {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
  padding: var(--s-8);
}

.dialog {
  width: 100%;
  max-width: 420px;
  background: var(--card);
  border: 1px solid var(--border-light);
  border-radius: var(--r-xl);
  padding: var(--s-8);
  box-shadow: 0 24px 64px rgb(0 0 0 / 0.5);
}

.dialog__title {
  font-size: var(--t-lg);
  font-weight: 600;
  color: var(--fg);
  margin-bottom: var(--s-4);
}

.dialog__detail {
  font-size: var(--t-sm);
  color: var(--fg-2);
  line-height: 1.6;
  margin-bottom: var(--s-8);
}

.dialog__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--s-4);
}

@keyframes slide-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (prefers-reduced-motion: reduce) {
  .toast { animation: none; }
}
</style>
