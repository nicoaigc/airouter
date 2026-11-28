<script setup lang="ts">
import AppButton from './AppButton.vue';
/**
 * 表格容器：统一表头、空态、加载态、错误态。
 *
 * 为什么要封装而不是每个页面写一遍 <table>：
 * 空态与错误态是最容易被漏写的两个分支 —— 漏了空态，页面在无数据时
 * 就是一片空白，使用者分不清"加载中"和"没有数据"；漏了错误态，
 * 接口挂了页面看起来和空数据一模一样。这两件事必须在组件层强制。
 */
export interface Column {
  key: string;
  label: string;
  /** 列宽，如 '120px' / '1fr' */
  width?: string;
  align?: 'left' | 'right' | 'center';
}

/**
 * 泛型 rows：让调用方的 slot 里 row 就是真实类型，不用写 as XxxRow。
 *
 * 之前用 Record<string, unknown>[]，结果是每个 slot 都要 `as XxxRow`，
 * 而 TS 会抱怨"两个类型不重叠"。泛型从根上解决，代价只是这里多一个 T。
 */
withDefaults(defineProps<{
  columns: Column[];
  rows: unknown[];
  rowKey: string;
  loading?: boolean;
  error?: string | null;
  emptyText?: string;
  /** 空态下的操作提示，如"点右上角新建" */
  emptyHint?: string;
  /**
   * default = 带外框、灰底表头、行分隔线的正式表格（各管理页）。
   * flat = 轻量表格：无外框、小号灰字表头、圆角行、行间留白，
   *        与总览页「按模型别名消耗」同一套视觉，用于嵌在区块卡片里的数据表。
   */
  variant?: 'default' | 'flat';
}>(), {
  loading: false,
  error: null,
  emptyText: '暂无数据',
  emptyHint: '',
  variant: 'default',
});

defineEmits<{ retry: [] }>();
</script>

<template>
  <div class="tbl" :class="{ 'tbl--flat': variant === 'flat' }">
    <!-- 表头：始终显示，即使无数据也让使用者知道有哪些列 -->
    <div class="tbl__head" :style="{ gridTemplateColumns: columns.map((c) => c.width ?? '1fr').join(' ') }">
      <div
        v-for="col in columns"
        :key="col.key"
        class="tbl__th"
        :style="{ textAlign: col.align ?? 'left' }"
      >
        {{ col.label }}
      </div>
    </div>

    <!-- 错误态优先于空态：接口挂了不能说"暂无数据" -->
    <div v-if="error" class="tbl__state tbl__state--error" role="alert">
      <p class="tbl__state-title">加载失败</p>
      <p class="tbl__state-detail">{{ error }}</p>
      <AppButton variant="ghost" @click="$emit('retry')">重试</AppButton>
    </div>

    <div v-else-if="loading" class="tbl__state" aria-live="polite">
      <span class="tbl__dot"></span>
      <p class="tbl__state-detail">正在加载…</p>
    </div>

    <div v-else-if="rows.length === 0" class="tbl__state">
      <p class="tbl__state-title">{{ emptyText }}</p>
      <p v-if="emptyHint" class="tbl__state-detail">{{ emptyHint }}</p>
    </div>

    <div v-else class="tbl__body">
      <div
        v-for="row in rows"
        :key="String((row as Record<string, unknown>)[rowKey])"
        class="tbl__row"
        :style="{ gridTemplateColumns: columns.map((c) => c.width ?? '1fr').join(' ') }"
      >
        <div
          v-for="col in columns"
          :key="col.key"
          class="tbl__td"
          :style="{ textAlign: col.align ?? 'left' }"
        >
          <slot :name="col.key" :row="row" :value="(row as Record<string, unknown>)[col.key]">
            {{ (row as Record<string, unknown>)[col.key] ?? '—' }}
          </slot>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tbl {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  overflow: hidden;
  background: var(--card);
}

.tbl__head,
.tbl__row {
  display: grid;
  gap: var(--s-4);
  padding: var(--s-4) var(--s-6);
  align-items: center;
}

.tbl__head {
  border-bottom: 1px solid var(--border);
  background: var(--elevated);
}

.tbl__th {
  font-size: var(--t-sm);
  color: var(--fg-3);
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.tbl__row {
  border-bottom: 1px solid var(--border);
  transition: background var(--dur) var(--ease);
}
.tbl__row:last-child { border-bottom: none; }
.tbl__row:hover { background: var(--elevated); }

.tbl__td {
  font-size: var(--t-md);
  color: var(--fg);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/**
 * ── flat 变体：对齐总览页「按模型别名消耗」的表格观感 ──
 * 区块卡片本身已有边框，这里再套一层框会变成"框中框"；
 * 表头压成小号灰字、数据行改成圆角块 + 行间留白，
 * 让两个区块读起来是同一套东西，而不是一个表格页风格混进概览页。
 */
.tbl--flat {
  border: none;
  border-radius: 0;
  background: transparent;
  overflow-x: auto;
}
/* 表头与数据行一起溢出、一起滚动，避免只滚 body 时列对不上 */
.tbl--flat > * { min-width: 730px; }
.tbl--flat .tbl__head,
.tbl--flat .tbl__row {
  gap: var(--s-5);
  padding: var(--s-4);
}
.tbl--flat .tbl__head {
  padding-top: 0;
  padding-bottom: var(--s-3);
  margin-bottom: var(--s-2);
  background: transparent;
}
.tbl--flat .tbl__th {
  font-size: var(--t-2xs);
  letter-spacing: 0.08em;
  color: var(--fg-4);
}
.tbl--flat .tbl__body {
  display: flex;
  flex-direction: column;
  gap: var(--s-2);
}
.tbl--flat .tbl__row {
  border-bottom: none;
  border-radius: var(--r-sm);
  font-size: var(--t-sm);
}
.tbl--flat .tbl__td { font-size: var(--t-sm); }
.tbl--flat .tbl__state { padding: var(--s-6) var(--s-4); }

.tbl__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--s-4);
  padding: var(--s-9) var(--s-6);
  text-align: center;
}

.tbl__state--error { background: color-mix(in srgb, var(--bad) 6%, transparent); }

.tbl__state-title { font-size: var(--t-md); color: var(--fg-2); }
.tbl__state-detail { font-size: var(--t-sm); color: var(--fg-3); max-width: 480px; }
.tbl__state--error .tbl__state-title { color: var(--bad); }

.tbl__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--neon);
  animation: pulse 1.2s ease-in-out infinite;
}

@keyframes pulse {
  0%, 100% { opacity: 0.3; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .tbl__dot { animation: none; opacity: 0.8; }
}
</style>
