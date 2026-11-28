<script setup lang="ts">
/**
 * 插件更新标记（D-62）。
 *
 * ── 为什么单独成组件 ──
 * `PluginsView.vue` 贴着 800 行门禁，而这段是**自带三态映射**的展示逻辑：
 * 「可更新 / 本地已改 / 未知」各自的颜色、文案、是否有按钮都不同。
 * 塞回页面里会让那个 v-if 树再长十几行，且它本身可以独立复用（比如将来
 * 做"全部更新"面板）。
 *
 * ── 三个状态必须是三件事，不能合并 ──
 * - `update_available`：上游变了。动作是"跟不跟"。
 * - `local_modified`：**本地**被改过。动作是"我的改动要不要保留"——
 *   覆盖会把它们静默抹掉，所以它比"有更新"更需要停下来看。
 * - `unknown`：没查到。动作是"重试或查网络"，**绝不是**"已是最新"。
 */
import type { PluginUpdateInfo } from '../api/client';

const props = defineProps<{
  info: PluginUpdateInfo | null;
  /** 是否显示"升级"按钮（页面决定，因为它要打开抽屉） */
  showUpgrade?: boolean;
}>();

const emit = defineEmits<{ upgrade: [] }>();

/** 变更的文件名，最多列 3 个 —— 再多会撑破一行，细节可在 title 里看 */
function changedNames(info: PluginUpdateInfo): string {
  const names = info.files.filter((f) => f.changed).map((f) => f.name);
  if (names.length === 0) return '';
  return names.length <= 3
    ? names.join('、')
    : `${names.slice(0, 3).join('、')} 等 ${names.length} 个`;
}
</script>

<template>
  <div v-if="props.info" class="upd">
    <div class="upd__tags">
      <span
        v-if="props.info.verdict === 'update_available'"
        class="tag tag--update"
        :title="props.info.message"
      >可更新</span>
      <span
        v-else-if="props.info.verdict === 'local_modified'"
        class="tag tag--modified"
        :title="props.info.message"
      >本地已改</span>
      <span
        v-else-if="props.info.verdict === 'unknown'"
        class="tag tag--unknown"
        :title="props.info.message"
      >未知</span>
      <span
        v-else
        class="tag tag--ok"
        :title="props.info.message"
      >最新</span>

      <button
        v-if="props.showUpgrade && props.info.verdict === 'update_available' && props.info.package"
        type="button"
        class="upd__btn"
        @click="emit('upgrade')"
      >升级…</button>
    </div>

    <p class="upd__detail">
      <span v-if="props.info.verdict === 'update_available'">
        变更：{{ changedNames(props.info) }}
        <template v-if="props.info.upstreamVersion && props.info.upstreamVersion !== props.info.installedVersion">
          · v{{ props.info.installedVersion }} → v{{ props.info.upstreamVersion }}
        </template>
      </span>
      <span v-else-if="props.info.verdict === 'local_modified'" class="warn">
        本地入口哈希与清单不符；覆盖安装会丢掉这些改动
      </span>
      <span v-else-if="props.info.verdict === 'unknown'" class="muted">
        {{ props.info.message }}
      </span>
      <span v-else class="muted">{{ props.info.files.length }} 个文件与上游一致</span>
    </p>

    <p v-if="props.info.package" class="upd__pkg mono">
      {{ props.info.package }}
      <template v-if="props.info.packageSource === 'catalog'">
        （按目录反查 · 安装时还没有来源记录）
      </template>
    </p>
  </div>
</template>

<style scoped>
.upd { margin-top: var(--s-3); }
.upd__tags { display: flex; gap: var(--s-3); align-items: center; flex-wrap: wrap; }
.upd__detail { margin-top: var(--s-2); font-size: var(--t-sm); color: var(--fg-3); line-height: 1.6; }
.upd__detail .warn { color: var(--warn); }
.upd__detail .muted { color: var(--fg-4); }
.upd__pkg { margin-top: 1px; font-size: var(--t-2xs); color: var(--fg-4); word-break: break-all; }

/* 更新是信息、不是故障：青色。只有「本地已改」用告警色，因为覆盖会丢改动 */
.tag--update { color: var(--neon); border-color: var(--neon-dim); background: var(--wash-2); }
.tag--modified { color: var(--warn); border-color: var(--warn); }
.tag--unknown { color: var(--fg-4); border-style: dashed; }
.tag--ok { color: var(--ok); border-color: transparent; }

/*
 * 升级按钮做成文字按钮而不是主按钮：它**不是**这张卡片的默认动作。
 * 卡片的主操作是启用/账号，升级是低频的维护动作 ——
 * 给它主按钮的视觉权重会让人误以为"该点的是这个"。
 */
.upd__btn {
  border: 1px solid var(--neon-dim);
  background: var(--wash-1);
  color: var(--neon);
  font-family: inherit;
  font-size: var(--t-2xs);
  padding: 2px var(--s-3);
  border-radius: var(--r-sm);
  cursor: pointer;
  transition: background .15s ease;
}
.upd__btn:hover { background: var(--wash-2); }
.upd__btn:focus-visible { outline: 2px solid var(--neon); outline-offset: 1px; }
</style>
