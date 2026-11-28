/**
 * 主题：跟随系统 + 可手动覆盖。
 *
 * ── 三态而不是两态 ──
 * 使用者心里的选项有三个：「跟着系统」「强制亮」「强制暗」。
 * 只做两态（亮/暗）会丢掉第一个 —— 于是系统在日落时切到暗色，
 * 而界面停在亮色不动，使用者得每天手动点一次。
 *
 * 所以状态是 `'system' | 'light' | 'dark'`：
 *   · `'system'`（默认）：实际值由 `prefers-color-scheme` 决定，且**实时跟随**
 *   · `'light'` / `'dark'`：手动覆盖，忽略系统变化
 *
 * ── 为什么不用 CSS 的 media query 直接做 ──
 * `@media (prefers-color-scheme: dark)` 只能表达「跟随系统」，
 * 一旦要「手动覆盖」就必须有一个能压过它的选择器 ——
 * 而 `html[data-theme=...]` 正是那个。两套机制混用会让优先级变成玄学
 * （media 里的 `:root` 与属性选择器谁赢取决于书写顺序和特异性）。
 * 所以**只有一套**：永远由 JS 把最终结果写进 `data-theme`，
 * CSS 只认属性，不写 media query。
 *
 * ── 首屏闪烁 ──
 * 主题必须在**首次绘制之前**应用，否则会看到一帧亮底闪成暗底。
 * 所以 `applyInitialTheme()` 在 `main.ts` 里、`createApp` 之前调用，
 * 且同步执行（不 await 任何东西）。
 */

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'airouter:theme';

/** 存储读写包一层：隐私模式下 localStorage 抛异常，不能让主题因此崩掉 */
function readStored(): ThemeMode | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : null;
  } catch {
    return null;
  }
}

function writeStored(mode: ThemeMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* 存不下就算了：本次会话内主题仍然生效，只是下次要重选 */
  }
}

/** 系统当前偏好；`matchMedia` 不可用时按暗色（本应用原本就是暗色起家） */
export function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** 把模式解算成实际主题 */
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === 'system' ? systemTheme() : mode;
}

/** 写入 DOM。`data-theme` 是全局唯一开关，CSS 只认它 */
function paint(theme: ResolvedTheme): void {
  document.documentElement.dataset.theme = theme;
}

let mode: ThemeMode = 'system';
const listeners = new Set<(m: ThemeMode, r: ResolvedTheme) => void>();
let mediaQuery: MediaQueryList | null = null;

function notify(): void {
  const resolved = resolveTheme(mode);
  for (const fn of listeners) fn(mode, resolved);
}

/**
 * 系统主题变化时，只在「跟随系统」模式下重绘。
 *
 * 手动覆盖时**必须无视**：否则使用者刚点了「暗色」，
 * 系统在日落时切亮色，界面跟着变回去 —— 手动选择变成了摆设。
 */
function onSystemChange(): void {
  if (mode !== 'system') return;
  paint(systemTheme());
  notify();
}

/**
 * 首屏调用：读偏好、算最终值、立刻写进 DOM。
 *
 * 返回后界面就已经是正确主题，不需要等 Vue 挂载 ——
 * 这正是避免闪烁的关键（挂载要等 JS bundle 执行完）。
 */
export function applyInitialTheme(): ThemeMode {
  mode = readStored() ?? 'system';
  paint(resolveTheme(mode));
  try {
    mediaQuery = window.matchMedia('(prefers-color-scheme: light)');
    mediaQuery.addEventListener('change', onSystemChange);
  } catch {
    mediaQuery = null;
  }
  return mode;
}

/** 当前模式（不是解算后的值） */
export function currentMode(): ThemeMode {
  return mode;
}

/** 切换模式：写库 + 重绘 + 通知 */
export function setTheme(next: ThemeMode): void {
  mode = next;
  writeStored(next);
  paint(resolveTheme(next));
  notify();
}

/**
 * 三态循环：system → light → dark → system。
 *
 * 为什么是循环而不是两个按钮：界面上只有一个位置（侧栏底部），
 * 一个按钮表达三个状态要靠 label 说清楚，比两个开关更省空间。
 */
export function cycleTheme(): ThemeMode {
  const order: ThemeMode[] = ['system', 'light', 'dark'];
  const next = order[(order.indexOf(mode) + 1) % order.length]!;
  setTheme(next);
  return next;
}

/** 订阅变化；返回取消函数 */
export function onThemeChange(fn: (m: ThemeMode, r: ResolvedTheme) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 测试用：重置内部状态 */
export function resetThemeForTest(): void {
  listeners.clear();
  mediaQuery?.removeEventListener('change', onSystemChange);
  mediaQuery = null;
  mode = 'system';
}
