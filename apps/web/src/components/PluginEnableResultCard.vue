<script setup lang="ts">
/**
 * 「最近一次启用」的结果卡（D-52 起）。
 *
 * ── 为什么单独成组件 ──
 * `PluginsView.vue` 贴着 800 行门禁，而这块是**一组完整的状态叙事**：
 * 授权记了没有、代码加载了没有、模型进目录了没有、下一步该做什么。
 * 它与页面的其余部分（列表、筛选、抽屉）没有共享状态，只有一份数据入参。
 *
 * ── 核心：接口成功 ≠ 能用 ──
 * `requiresRestart` 为真时，授权已进库但代码还没加载，此时去登录一定失败。
 * 这一格必须给出**可照抄的下一步**（重启命令），而不是只说"需要重启" ——
 * 后者要求人自己去找怎么重启，而这条路径上的人通常已经不确定自己在哪一步。
 */
import { RESTART_COMMAND } from '../plugin-status';
import type { PluginEnableResult } from '../api/client';
import AppButton from './AppButton.vue';

const props = defineProps<{ result: PluginEnableResult }>();
const emit = defineEmits<{ copy: [text: string] }>();
</script>

<template>
  <div class="card result">
    <h2 class="card__title">最近一次启用</h2>
    <p class="result__line">
      {{ props.result.pluginId }} · {{ props.result.protocol }} ·
      可用模型 {{ props.result.modelsAvailable.length }} 个
    </p>

    <div v-if="props.result.requiresRestart" class="warn-box">
      <p><strong>授权已记录，但插件代码还没加载</strong> —— 现在登录会失败。</p>
      <p class="card__hint">{{ props.result.note }}</p>
      <p class="env-row">
        <code class="env">{{ RESTART_COMMAND }}</code>
        <AppButton variant="subtle" @click="emit('copy', RESTART_COMMAND)">复制命令</AppButton>
      </p>
      <p v-if="props.result.requiredEnv" class="card__hint">
        环境变量 <span class="mono">{{ props.result.requiredEnv }}</span>
        <strong>是可选的</strong>（授权已进数据库，界面就是主路径）。
      </p>
      <p class="card__hint">重启服务后，再回到本页登录。</p>
    </div>

    <p class="card__hint">{{ props.result.nextStep }} —— 需要到「智能路由」手工建立别名绑定。</p>
    <div v-if="props.result.modelsAvailable.length > 0" class="chips">
      <span v-for="m in props.result.modelsAvailable" :key="m" class="chip mono">{{ m }}</span>
    </div>

    <!--
      目录没建起来：插件声明了模型，但这份清单还没写进目录。
      此时「智能路由」的模型下拉是空的，人会以为插件没装好。
      直接给出唯一要做的那一步（去点刷新），比让他自己猜要快得多。
    -->
    <p
      v-if="props.result.catalogReady === false && props.result.modelsAvailable.length > 0"
      class="card__hint"
    >
      模型目录还没同步 —— 「智能路由」里暂时选不到模型。
      去「模型目录」页点一次「刷新」即可，不必重启。
    </p>
  </div>
</template>

<style scoped>
.result__line { font-size: var(--t-sm); color: var(--fg-2); margin-bottom: var(--s-4); }
.warn-box {
  padding: var(--s-4) var(--s-5);
  margin-bottom: var(--s-4);
  border: 1px solid var(--warn);
  border-radius: var(--r-md);
  background: var(--elevated);
}
.warn-box p { font-size: var(--t-sm); line-height: 1.7; }
.warn-box strong { color: var(--warn); }
.env-row { display: flex; align-items: center; gap: var(--s-4); margin: var(--s-4) 0; flex-wrap: wrap; }
.env {
  padding: var(--s-3) var(--s-4); background: var(--elevated);
  border: 1px solid var(--border-light); border-radius: var(--r-sm);
  font-family: var(--font); font-size: var(--t-sm); color: var(--neon);
  word-break: break-all; user-select: all;
}
.chips { display: flex; flex-wrap: wrap; gap: var(--s-3); margin-top: var(--s-3); }
.chip {
  font-size: var(--t-2xs); padding: 1px var(--s-3); border-radius: var(--r-sm);
  border: 1px solid var(--border-light); color: var(--fg-2);
}
.mono { font-family: var(--font); font-size: var(--t-sm); }
</style>
