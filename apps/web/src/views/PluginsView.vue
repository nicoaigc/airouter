<script setup lang="ts">
/**
 * 插件管理（对应原型 P12 / FR-23/24/25 / NFR-17）。
 *
 * 启用抽屉是这一页的核心，不是装饰：
 * 后端 `registry.enable` 要求 `acknowledgedPaths` 覆盖清单声明的**每一条**
 * 可读路径，缺一条就 400。前端默认一个都不勾，强制逐项看过再确认 ——
 * 如果默认全勾，等于把"显式授权"退化成"点一下确定"。
 *
 * 插件是**声明 + 数据**，不执行插件自带代码；自动发现默认且恒为关闭。
 */
import { onMounted, ref, computed } from 'vue';
import {
  api, ApiError,
  type PluginSummary, type PluginEnableResult,
} from '../api/client';
import AppButton from '../components/AppButton.vue';
import { toast, confirm } from '../state/ui';

const plugins = ref<PluginSummary[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const busy = ref(false);
const actionError = ref<string | null>(null);
const enableResult = ref<PluginEnableResult | null>(null);

interface EnableDraft {
  plugin: PluginSummary;
  acknowledged: string[];
}
const draft = ref<EnableDraft | null>(null);

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    plugins.value = (await api.plugins()).data;
  } catch (e) {
    error.value = errText(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function openEnable(p: PluginSummary): void {
  actionError.value = null;
  enableResult.value = null;
  // 刻意不预填：逐项确认必须由人来做
  draft.value = { plugin: p, acknowledged: [] };
}

function togglePath(path: string): void {
  const d = draft.value;
  if (!d) return;
  d.acknowledged = d.acknowledged.includes(path)
    ? d.acknowledged.filter((x) => x !== path)
    : [...d.acknowledged, path];
}

const missingPaths = computed(() => {
  const d = draft.value;
  if (!d) return [];
  return d.plugin.permissions.readablePaths.filter((p) => !d.acknowledged.includes(p));
});

const canEnable = computed(() => Boolean(draft.value) && missingPaths.value.length === 0);

async function submitEnable(): Promise<void> {
  const d = draft.value;
  if (!d || !canEnable.value) return;
  busy.value = true;
  actionError.value = null;
  try {
    const r = await api.enablePlugin(d.plugin.id, d.acknowledged);
    enableResult.value = r;
    draft.value = null;
    await load();
    toast(`已启用 ${r.pluginId}`, 'ok');
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function disable(p: PluginSummary): Promise<void> {
  const ok = await confirm({
    title: `停用 ${p.id}？`,
    detail: '对应账户会立即标为停用并从候选中移除；已有别名绑定保留，不会被删除。',
    confirmText: '停用',
  });
  if (!ok) return;
  busy.value = true;
  actionError.value = null;
  try {
    await api.disablePlugin(p.id);
    await load();
    toast(`已停用 ${p.id}`, 'ok');
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">插件管理</h1>
        <p class="page-sub">
          把本机已登录工具的订阅包装成上游。默认<strong>全部停用</strong>，逐个显式启用。
        </p>
      </div>
      <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
    </header>

    <div class="notice">
      <p>
        插件只是<strong>声明 + 数据</strong>：清单写明「读哪个文件、发往哪个域名、走哪种协议」，
        由网关统一执行，<strong>不运行插件自带代码</strong>。自动发现默认且恒为关闭；
        启用前会逐项列出将读取的本机路径，凭据不进日志、不进导出。
      </p>
    </div>

    <div v-if="error" class="err" role="alert">
      <p>加载失败：{{ error }}</p>
      <AppButton variant="ghost" @click="load">重试</AppButton>
    </div>
    <div v-if="actionError" class="err" role="alert">操作失败：{{ actionError }}</div>

    <div v-if="enableResult" class="card result">
      <h2 class="card__title">最近一次启用</h2>
      <p class="result__line">
        {{ enableResult.pluginId }} · {{ enableResult.protocol }} ·
        可用模型 {{ enableResult.modelsAvailable.length }} 个
      </p>
      <p class="card__hint">{{ enableResult.nextStep }} —— 需要到「智能路由」手工建立别名绑定。</p>
      <div v-if="enableResult.modelsAvailable.length > 0" class="chips">
        <span v-for="m in enableResult.modelsAvailable" :key="m" class="chip mono">{{ m }}</span>
      </div>
    </div>

    <div v-if="loading && plugins.length === 0" class="hint">正在加载…</div>
    <div v-else-if="plugins.length === 0" class="card empty">
      <p class="empty__title">没有已注册的插件</p>
      <p class="card__hint">插件清单需要显式放到本机插件目录，或编译期注册；不会自动扫描发现。</p>
    </div>

    <div v-else class="cards">
      <article v-for="p in plugins" :key="p.id" :class="['card plugin', { 'plugin--on': p.enabled }]">
        <div class="plugin__head">
          <div>
            <h2 class="plugin__name mono">{{ p.id }}</h2>
            <p class="plugin__ver muted">v{{ p.version }} · {{ p.protocols.join(' / ') }}</p>
          </div>
          <span :class="['tag', p.enabled ? 'tag--ok' : 'tag--off']">
            {{ p.enabled ? '已启用' : '已停用' }}
          </span>
        </div>

        <dl class="kv">
          <dt>可读路径</dt>
          <dd>
            <span v-if="p.permissions.readablePaths.length === 0" class="muted">不读取本机文件</span>
            <span v-for="path in p.permissions.readablePaths" :key="path" class="path mono">{{ path }}</span>
          </dd>
          <dt>出站域名</dt>
          <dd>
            <span v-for="h in p.permissions.allowedOutboundHosts" :key="h" class="path mono">{{ h }}</span>
            <span v-if="p.permissions.allowedOutboundHosts.length === 0" class="muted">未声明</span>
          </dd>
          <dt>系统凭据</dt>
          <dd class="mono">{{ p.permissions.mayReadSystemCredentials ? '是（需逐项授权）' : '否' }}</dd>
          <dt>自动发现</dt>
          <dd class="mono">{{ p.autoDiscovery ? '开启' : '关闭' }}</dd>
          <dt>指纹</dt>
          <dd class="mono muted">{{ p.fingerprint ?? '—' }}</dd>
        </dl>

        <div class="plugin__actions">
          <AppButton v-if="!p.enabled" variant="primary" :disabled="busy" @click="openEnable(p)">启用</AppButton>
          <AppButton v-else variant="danger" :disabled="busy" @click="disable(p)">停用</AppButton>
        </div>
      </article>
    </div>

    <!-- 启用授权抽屉 -->
    <div v-if="draft" class="overlay" @click.self="draft = null">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="插件启用授权">
        <header class="drawer__head">
          <div>
            <h2 class="drawer__title">启用 {{ draft.plugin.id }}</h2>
            <p class="drawer__sub">逐项确认将读取的本机路径（Q-18 显式授权）</p>
          </div>
          <AppButton variant="ghost" @click="draft = null">关闭</AppButton>
        </header>

        <div class="drawer__body">
          <p class="warn-box">
            启用会读取下列文件里的凭据，并把它包装成一个上游账户。
            <strong>不会自动发现其它路径</strong>，也不会执行插件代码。
          </p>

          <div v-if="draft.plugin.permissions.readablePaths.length === 0" class="card__hint">
            该插件未声明任何可读路径，无需逐项授权。
          </div>

          <label
            v-for="path in draft.plugin.permissions.readablePaths"
            :key="path"
            class="grant"
          >
            <input
              type="checkbox"
              :checked="draft.acknowledged.includes(path)"
              @change="togglePath(path)"
            />
            <span class="mono">{{ path }}</span>
          </label>

          <p v-if="missingPaths.length > 0" class="missing">
            还有 {{ missingPaths.length }} 条路径未确认，服务端会拒绝启用。
          </p>
          <p v-else class="granted">已覆盖全部声明路径，可以启用。</p>

          <p class="card__hint">
            出站域名白名单：
            <span v-for="h in draft.plugin.permissions.allowedOutboundHosts" :key="h" class="mono">{{ h }} </span>
            <span v-if="draft.plugin.permissions.allowedOutboundHosts.length === 0">未声明</span>
          </p>
        </div>

        <footer class="drawer__foot">
          <AppButton variant="ghost" @click="draft = null">取消</AppButton>
          <AppButton variant="primary" :disabled="!canEnable" :loading="busy" @click="submitEnable">
            确认启用
          </AppButton>
        </footer>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 680px; line-height: 1.7; }
.page-sub strong { color: var(--fg-2); }

.notice {
  padding: var(--s-5); margin-bottom: var(--s-6);
  background: var(--card); border: 1px solid var(--border); border-left: 3px solid var(--neon-dim);
  border-radius: var(--r-md); font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7;
}
.notice strong { color: var(--fg-2); }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.card__title { font-size: var(--t-md); font-weight: 600; color: var(--fg); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.result { margin-bottom: var(--s-6); }
.result__line { font-size: var(--t-sm); color: var(--fg-2); margin: var(--s-3) 0; }
.chips { display: flex; flex-wrap: wrap; gap: var(--s-3); margin-top: var(--s-4); }
.chip { padding: 2px var(--s-4); border: 1px solid var(--border-light); border-radius: var(--r-sm); font-size: var(--t-sm); color: var(--fg-2); }

.cards { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--s-5); }
.plugin { display: flex; flex-direction: column; }
.plugin--on { border-left: 3px solid var(--ok); }
.plugin__head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-4); }
.plugin__name { font-size: var(--t-md); color: var(--fg); }
.plugin__ver { font-size: var(--t-sm); margin-top: var(--s-2); }
.tag { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); white-space: nowrap; }
.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--off { color: var(--fg-4); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }

.kv { display: grid; grid-template-columns: 90px 1fr; gap: var(--s-3) var(--s-4); margin: var(--s-6) 0; font-size: var(--t-sm); }
.kv dt { color: var(--fg-4); }
.kv dd { margin: 0; color: var(--fg-2); display: flex; flex-wrap: wrap; gap: var(--s-2); }
.path { padding: 1px var(--s-3); background: var(--elevated); border-radius: var(--r-sm); word-break: break-all; }
.plugin__actions { margin-top: auto; display: flex; justify-content: flex-end; }

.empty { text-align: center; padding: var(--s-9); }
.empty__title { font-size: var(--t-md); color: var(--fg-2); margin-bottom: var(--s-3); }
.hint { font-size: var(--t-sm); color: var(--fg-4); }
.err { display: flex; align-items: center; justify-content: space-between; gap: var(--s-5); padding: var(--s-5); margin-bottom: var(--s-5); border: 1px solid var(--bad); border-radius: var(--r-lg); color: var(--bad); font-size: var(--t-sm); }

.overlay { position: fixed; inset: 0; background: rgb(0 0 0 / 0.6); z-index: 150; }
.drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(560px, 100%); background: var(--card); border-left: 1px solid var(--border-light); display: flex; flex-direction: column; }
.drawer__head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-5); padding: var(--s-6); border-bottom: 1px solid var(--border); }
.drawer__title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); }
.drawer__sub { font-size: var(--t-sm); color: var(--fg-4); margin-top: var(--s-2); }
.drawer__body { flex: 1; overflow-y: auto; padding: var(--s-6); }
.drawer__foot { display: flex; justify-content: flex-end; gap: var(--s-4); padding: var(--s-6); border-top: 1px solid var(--border); }

.warn-box { padding: var(--s-5); margin-bottom: var(--s-6); border: 1px solid var(--warn); border-radius: var(--r-md); font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7; }
.warn-box strong { color: var(--warn); }
.grant { display: flex; align-items: center; gap: var(--s-4); padding: var(--s-4); margin-bottom: var(--s-3); background: var(--elevated); border: 1px solid var(--border-light); border-radius: var(--r-md); cursor: pointer; }
.grant input { accent-color: var(--neon); width: 15px; height: 15px; }
.grant span { word-break: break-all; }
.missing { font-size: var(--t-sm); color: var(--warn); margin: var(--s-5) 0; }
.granted { font-size: var(--t-sm); color: var(--ok); margin: var(--s-5) 0; }
</style>
