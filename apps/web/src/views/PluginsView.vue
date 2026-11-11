<script setup lang="ts">
/**
 * 插件管理（对应原型 P12 / FR-23/24/25 / NFR-17）。
 *
 * 启用抽屉是这一页的核心，不是装饰：
 * 后端 `registry.enable` 要求 `acknowledgedPaths` 覆盖清单声明的**每一条**
 * 可读路径，缺一条就 400。前端默认一个都不勾，强制逐项看过再确认 ——
 * 如果默认全勾，等于把"显式授权"退化成"点一下确定"。
 *
 * ── 两类插件必须分开处理（D-30 / D-31）──
 * `declarative` 只读本机文件里的凭据，`runtime` 会**在网关进程里跑第三方代码**。
 * 两者是两种风险，授权字段也不同（`acknowledgedPaths` vs `acknowledgedCode`），
 * 所以启用抽屉按 `executionModel` 走不同分支，而不是共用一个复选框列表。
 *
 * 运行时插件启用后还差一步才可用：**登录**。少了这一步，
 * 账户存在、绑定在，但每次请求都会因无 token 报 `not_logged_in`。
 */
import { onMounted, ref, computed } from 'vue';
import {
  api, ApiError,
  type PluginSummary, type PluginEnableResult,
} from '../api/client';
import AppButton from '../components/AppButton.vue';
import PluginLoginDrawer from '../components/PluginLoginDrawer.vue';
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
  acknowledgedCode: boolean;
}
const draft = ref<EnableDraft | null>(null);

/** 正在登录的插件（null = 登录抽屉关闭） */
const loginFor = ref<PluginSummary | null>(null);

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

function isRuntime(p: PluginSummary): boolean {
  return p.executionModel === 'runtime';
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
  draft.value = { plugin: p, acknowledged: [], acknowledgedCode: false };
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

const canEnable = computed(() => {
  const d = draft.value;
  if (!d) return false;
  /**
   * 运行时插件：路径与代码是**两道独立闸门**，都过了才能启用。
   * 只校路径会让"确认了文件、没确认代码"也能提交，然后被服务端 400 打回 ——
   * 那一刻使用者已经点过"确认启用"，体验上像是失败了。
   */
  if (isRuntime(d.plugin)) {
    return missingPaths.value.length === 0 && d.acknowledgedCode;
  }
  return missingPaths.value.length === 0;
});

async function submitEnable(): Promise<void> {
  const d = draft.value;
  if (!d || !canEnable.value) return;
  busy.value = true;
  actionError.value = null;
  try {
    const r = await api.enablePlugin(
      d.plugin.id,
      d.acknowledged,
      isRuntime(d.plugin) ? true : undefined,
    );
    enableResult.value = r;
    const wasRuntime = isRuntime(d.plugin);
    const target = d.plugin;
    draft.value = null;
    await load();
    /**
     * ── 区分"启用成功"与"代码已加载"（D-33）──
     *
     * 运行时插件的启用分两层：① 授权（本次请求能做到）② 代码加载
     * （只能靠 RUNTIME_PLUGINS + 重启）。没配环境变量时接口仍会成功，
     * 但 `r.enabled` 是 false —— 此时**绝不能**引导去登录：
     * `/auth/start` 必然 404 `runtime plugin not loaded`，
     * 使用者会以为"登录坏了"，而真实原因是代码没加载。
     *
     * 所以这里分成两条路：能登录 → 直接开面板；不能 → 停在下方的重启指引上。
     */
    if (r.requiresRestart) {
      toast(`已记录授权，但插件代码未加载 —— 需重启`, 'info', 8000);
      return;
    }
    toast(`已启用 ${r.pluginId}`, 'ok');
    /**
     * 运行时插件启用后**立刻引导去登录** —— 启用本身不产生可用凭据，
     * 停在这里的话使用者会以为已经能用了。
     */
    if (wasRuntime) loginFor.value = { ...target };
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function disable(p: PluginSummary): Promise<void> {
  const runtime = isRuntime(p);
  const ok = await confirm({
    title: `停用 ${p.id}？`,
    detail: runtime
      ? '账户会立即停用并从候选移除。注意：插件代码已加载进进程，真正撤销执行权限需要重启（并从 RUNTIME_PLUGINS 移除）。'
      : '对应账户会立即标为停用并从候选中移除；已有别名绑定保留，不会被删除。',
    confirmText: '停用',
  });
  if (!ok) return;
  busy.value = true;
  actionError.value = null;
  try {
    const r = await api.disablePlugin(p.id);
    await load();
    toast(`已停用 ${p.id}`, r.requiresRestart ? 'info' : 'ok');
    if (r.requiresRestart) {
      toast('插件代码仍在内存中，需重启服务才完全撤销', 'info', 6000);
    }
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}

function openLogin(p: PluginSummary): void {
  loginFor.value = p;
}

/**
 * 复制环境变量值。
 *
 * `navigator.clipboard` 在非 HTTPS 下可能不可用（本机 127.0.0.1 属安全上下文，
 * 一般没问题），失败时退化为"选中提示"—— 而不是静默什么都不发生，
 * 那会让人反复点按钮。
 */
async function copyEnv(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', 'ok');
  } catch {
    toast('复制失败，请手动选中', 'info');
  }
}

/** 登录抽屉里状态变了（登录成功/登出）→ 刷新列表上的标签 */
async function onLoginChanged(): Promise<void> {
  await load();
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
        插件分两类，<strong>风险等级不同</strong>：<span class="pill">声明式</span>
        只读本机文件里的凭据，由网关统一执行；<span class="pill pill--rt">运行时</span>
        会<strong>在网关进程里运行第三方代码</strong>，启用时需单独确认，
        且启用后还要走一次登录才可用。自动发现默认且恒为关闭；
        凭据不进日志、不进导出。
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

      <!--
        代码未加载：这是最关键的一种状态。
        接口成功 ≠ 能用，必须给出可照抄的下一步，而不是只说"需要重启"。
      -->
      <div v-if="enableResult.requiresRestart" class="warn-box">
        <p><strong>授权已记录，但插件代码还没加载</strong> —— 现在登录会失败。</p>
        <p class="card__hint">{{ enableResult.note }}</p>
        <p v-if="enableResult.requiredEnv" class="env-row">
          <code class="env">{{ enableResult.requiredEnv }}</code>
          <AppButton variant="subtle" @click="copyEnv(enableResult.requiredEnv)">复制</AppButton>
        </p>
        <p class="card__hint">改完环境变量后<strong>重启服务</strong>，再回到本页登录。</p>
      </div>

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
      <article
        v-for="p in plugins"
        :key="p.id"
        :class="['card plugin', { 'plugin--on': p.enabled, 'plugin--rt': isRuntime(p) }]"
      >
        <div class="plugin__head">
          <div>
            <h2 class="plugin__name mono">{{ p.id }}</h2>
            <p class="plugin__ver muted">v{{ p.version }} · {{ p.protocols.join(' / ') }}</p>
          </div>
          <div class="tags">
            <span :class="['tag', isRuntime(p) ? 'tag--rt' : 'tag--decl']">
              {{ isRuntime(p) ? '运行时' : '声明式' }}
            </span>
            <span :class="['tag', p.enabled ? 'tag--ok' : 'tag--off']">
              {{ p.enabled ? '已启用' : '已停用' }}
            </span>
          </div>
        </div>

        <dl class="kv">
          <!-- 运行时插件加载失败：必须显示原因，否则"启用不了"无从判断 -->
          <template v-if="isRuntime(p) && p.loadError">
            <dt>加载状态</dt>
            <dd class="err-inline mono">{{ p.loadError }}</dd>
          </template>
          <template v-if="isRuntime(p) && p.providers && p.providers.length > 0">
            <dt>Provider</dt>
            <dd>
              <span v-for="pr in p.providers" :key="pr" class="path mono">{{ pr }}</span>
            </dd>
          </template>
          <template v-if="isRuntime(p) && p.loginHints && p.loginHints.length > 0">
            <dt>登录要求</dt>
            <dd class="mono muted">{{ p.loginHints.join(' / ') }}</dd>
          </template>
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
          <dt>{{ isRuntime(p) ? '入口哈希' : '指纹' }}</dt>
          <dd class="mono muted">
            {{ isRuntime(p) ? (p.pinnedSha256 ?? '未固定') : (p.fingerprint ?? '—') }}
          </dd>
        </dl>

        <div class="plugin__actions">
          <AppButton v-if="!p.enabled" variant="primary" :disabled="busy" @click="openEnable(p)">启用</AppButton>
          <template v-else>
            <!-- 运行时：启用 ≠ 可用，还要登录 -->
            <AppButton v-if="isRuntime(p)" variant="primary" :disabled="busy" @click="openLogin(p)">
              登录 / 凭据
            </AppButton>
            <AppButton variant="danger" :disabled="busy" @click="disable(p)">停用</AppButton>
          </template>
        </div>
      </article>
    </div>

    <!-- 启用授权抽屉 -->
    <div v-if="draft" class="overlay" @click.self="draft = null">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="插件启用授权">
        <header class="drawer__head">
          <div>
            <h2 class="drawer__title">启用 {{ draft.plugin.id }}</h2>
            <p class="drawer__sub">
              {{ isRuntime(draft.plugin)
                ? '逐项确认将要读取的路径，并单独确认执行第三方代码'
                : '逐项确认将读取的本机路径（Q-18 显式授权）' }}
            </p>
          </div>
          <AppButton variant="ghost" @click="draft = null">关闭</AppButton>
        </header>

        <div class="drawer__body">
          <p class="warn-box">
            启用会读取下列文件里的凭据，并把它包装成一个上游账户。
            <strong>不会自动发现其它路径</strong>。
            <template v-if="!isRuntime(draft.plugin)">也不会执行插件代码。</template>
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

          <!-- 闸门③：执行代码是**另一种**风险，必须单独确认 -->
          <label v-if="isRuntime(draft.plugin)" class="grant grant--code">
            <input type="checkbox" v-model="draft.acknowledgedCode" />
            <span>
              我知道这会在网关进程内<strong>执行第三方代码</strong>，
              它与网关同权限，能读写进程可及的一切。
              <span v-if="draft.plugin.pinnedSha256" class="mono">
                已固定入口哈希：{{ draft.plugin.pinnedSha256 }}
              </span>
            </span>
          </label>

          <p v-if="missingPaths.length > 0" class="missing">
            还有 {{ missingPaths.length }} 条路径未确认，服务端会拒绝启用。
          </p>
          <p v-else-if="isRuntime(draft.plugin) && !draft.acknowledgedCode" class="missing">
            请确认执行第三方代码。
          </p>
          <p v-else class="granted">已覆盖全部声明项，可以启用。</p>

          <p class="card__hint">
            出站域名白名单：
            <span v-for="h in draft.plugin.permissions.allowedOutboundHosts" :key="h" class="mono">{{ h }} </span>
            <span v-if="draft.plugin.permissions.allowedOutboundHosts.length === 0">未声明</span>
          </p>

          <p v-if="isRuntime(draft.plugin)" class="card__hint">
            启用后还需<strong>登录</strong>一次才能取到凭据 —— 下一步会直接打开登录面板。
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

    <!-- 登录抽屉（运行时插件） -->
    <PluginLoginDrawer
      v-if="loginFor"
      :plugin-id="loginFor.id"
      :plugin-name="loginFor.id"
      @close="loginFor = null"
      @changed="onLoginChanged"
    />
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
/* 运行时插件用告警色：它执行代码，视觉上不能与声明式同档 */
.tag--rt { color: var(--warn); border-color: var(--warn); }
.tag--decl { color: var(--fg-4); }
.tags { display: flex; gap: var(--s-3); align-items: center; }
.plugin--rt { border-left-color: var(--warn); }
.pill {
  font-size: var(--t-2xs); padding: 1px var(--s-3); border-radius: var(--r-sm);
  border: 1px solid var(--border-light); color: var(--fg-2); white-space: nowrap;
}
.pill--rt { color: var(--warn); border-color: var(--warn); }
.err-inline { color: var(--bad); word-break: break-all; }
.env-row { display: flex; align-items: center; gap: var(--s-4); margin: var(--s-4) 0; flex-wrap: wrap; }
.env {
  padding: var(--s-3) var(--s-4); background: var(--elevated);
  border: 1px solid var(--border-light); border-radius: var(--r-sm);
  font-family: var(--font); font-size: var(--t-sm); color: var(--neon);
  word-break: break-all; user-select: all;
}
.result .warn-box { margin: var(--s-5) 0; }
.result .warn-box .card__hint { margin-top: var(--s-3); }
.grant--code { align-items: flex-start; border-color: var(--warn); background: color-mix(in srgb, var(--warn) 8%, var(--elevated)); }
.grant--code span { line-height: 1.7; }
.grant--code strong { color: var(--warn); }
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
