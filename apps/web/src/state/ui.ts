/**
 * 轻量状态管理：提示条与确认框。
 *
 * 用 reactive 单例而不是 Pinia：整个应用只有一个 toast 队列和一个
 * 确认框，引入状态管理库只为这点事属于过度设计。
 *
 * 确认框做成「返回 Promise」而不是「回调」：
 * 调用点可以写成 `if (await confirm({...})) { ... }`，
 * 这种写法比传 onOk/onCancel 两个回调更难写错（回调最容易漏掉取消分支）。
 */
import { reactive, readonly } from 'vue';

export type ToastKind = 'ok' | 'bad' | 'info';

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
}

const state = reactive({
  toasts: [] as Toast[],
});

let nextId = 1;

export function toast(text: string, kind: ToastKind = 'info', ttlMs = 4000): void {
  const id = nextId++;
  state.toasts.push({ id, kind, text });
  /**
   * 自动消失。不设 ttl=0 的常驻提示 —— 常驻提示会堆积，
   * 最终使用者学会无视它们，那等于没有提示。
   */
  if (ttlMs > 0) {
    setTimeout(() => dismiss(id), ttlMs);
  }
}

export function dismiss(id: number): void {
  const i = state.toasts.findIndex((t) => t.id === id);
  if (i >= 0) state.toasts.splice(i, 1);
}

export const toasts = readonly(state).toasts;

/* ── 确认框 ───────────────────────────────────────────────── */

export interface ConfirmOptions {
  title: string;
  /** 说明后果。删除类操作必须写清"会连带删除什么"，否则使用者点完才后悔。 */
  detail?: string;
  confirmText?: string;
  cancelText?: string;
  /** 破坏性操作：确认按钮用危险色 */
  danger?: boolean;
}

interface ConfirmState extends ConfirmOptions {
  open: boolean;
  resolve: ((ok: boolean) => void) | null;
}

const confirmState = reactive<ConfirmState>({
  open: false,
  title: '',
  resolve: null,
});

export function confirm(opts: ConfirmOptions): Promise<boolean> {
  /**
   * 若已有确认框打开，先把它的 Promise 结为 false。
   * 否则那个调用点会永远 pending —— 表现为"点了删除没反应"，
   * 而真正的原因是上一次的确认框还没关。
   */
  if (confirmState.resolve) {
    confirmState.resolve(false);
    confirmState.resolve = null;
  }
  Object.assign(confirmState, opts, { open: true });
  return new Promise<boolean>((resolve) => {
    confirmState.resolve = resolve;
  });
}

export function resolveConfirm(ok: boolean): void {
  confirmState.resolve?.(ok);
  confirmState.resolve = null;
  confirmState.open = false;
}

export const confirmBox = confirmState;
