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
 * ── 状态标签一律取自 `plugin-status.ts`（PRD §3.1 的唯一显示口径）──
 * 本页**不**拿 `present` / `authorized` / `codeLoaded` 自己拼状态。
 * D-32 的教训：三处各算一次，最后列表说"未启用"、接口说"成功"、
 * 登录说"未加载"，使用者只能在页面之间反复刷新。
 */
import { onMounted, ref, computed } from 'vue';
import {
  api, ApiError,
  type PluginSummary, type PluginEnableResult,
} from '../api/client';
import {
  ALL_STATES, RESTART_COMMAND, labelOf, loadFailedBanner, restartBanner, statusOf, toneOf,
  type PluginState,
} from '../plugin-status';
import AppButton from '../components/AppButton.vue';
import PluginAccountList from '../components/PluginAccountList.vue';
import PluginInstallDrawer from '../components/PluginInstallDrawer.vue';
import PluginUninstallDialog from '../components/PluginUninstallDialog.vue';
import { toast, confirm } from '../state/ui';

const plugins = ref<PluginSummary[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const busy = ref(false);
const actionError = ref<string | null>(null);
const enableResult = ref<PluginEnableResult | null>(null);

/** REQ-12：授权了但代码未加载的插件数（口径来自后端 meta） */
const restartPending = ref(0);
/**
 * 加载失败的插件数（同样来自后端 meta，**不与待重启合并**）。
 *
 * 两者合并在页面上会变成一句"重启就好"的暗示，而重启修不好坏掉的代码。
 */
const loadFailed = ref(0);

/** 状态筛选（REQ-20）。null = 不筛选 */
const filterState = ref<PluginState | null>(null);

interface EnableDraft {
  plugin: PluginSummary;
  acknowledged: string[];
  acknowledgedCode: boolean;
}
const draft = ref<EnableDraft | null>(null);

/**
 * 账号管理抽屉（D-37 / D-41）。
 *
 * ── 这里**没有**"插件级登录"状态，是有意的 ──
 * 登录是账号上的动作。曾经卡片上还有一个不指定账号的「登录」按钮，
 * 它隐式登录 `default` 槽位 —— 多账号下说不清登的是谁，还会安静改掉
 * 那个账号的凭据。现在唯一入口是这个抽屉，登录只能从具体账号行发起。
 */
const accountsFor = ref<PluginSummary | null>(null);
/** 安装抽屉开关 */
const installing = ref(false);
/** 待卸载确认的插件 */
const uninstalling = ref<PluginSummary | null>(null);

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

function isRuntime(p: PluginSummary): boolean {
  return p.executionModel === 'runtime';
}

/**
 * 取状态。后端一定给 `state`，但界面要能扛住老后端（或不一致的缓存）——
 * `statusOf` 对未知值返回"未知状态"而不是抛错，这样整页不会因为
 * 一张卡片的状态字段缺失而白屏。
 */
function statusOfPlugin(p: PluginSummary) {
  return statusOf(p.state);
}

const visible = computed(() => {
  const f = filterState.value;
  return f === null ? plugins.value : plugins.value.filter((p) => p.state === f);
});

/** 各状态计数（REQ-20：页头显示「运行中 N / 待重启 M」） */
const counts = computed<Record<PluginState, number>>(() => {
  const out = {} as Record<PluginState, number>;
  for (const s of ALL_STATES) out[s] = 0;
  for (const p of plugins.value) {
    if (out[p.state] !== undefined) out[p.state] += 1;
  }
  return out;
});

const banner = computed(() => restartBanner(restartPending.value));
const failedBanner = computed(() => loadFailedBanner(loadFailed.value));

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const r = await api.plugins();
    plugins.value = r.data;
    restartPending.value = r.meta?.restartPending ?? 0;
    loadFailed.value = r.meta?.loadFailed ?? 0;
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
     * （只能靠重启）。授权已写库但代码没加载时接口仍会成功，
     * 但 `r.enabled` 是 false —— 此时**绝不能**引导去登录：
     * `/auth/start` 必然 404 `runtime plugin not loaded`，
     * 使用者会以为"登录坏了"，而真实原因是代码没加载。
     */
    if (r.requiresRestart) {
      toast('已记录授权，但插件代码未加载 —— 需重启后才生效', 'info', 8000);
      return;
    }
    toast(`已启用 ${r.pluginId}`, 'ok');
    /**
     * 运行时插件启用后**立刻打开账号列表** —— 启用本身不产生可用凭据，
     * 停在这里的话使用者会以为已经能用了。
     * 打开的是账号列表而不是登录抽屉：登录必须先有账号，且要指定是哪个账号。
     */
    if (wasRuntime) accountsFor.value = { ...target };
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
      ? '账户会立即停用并从候选移除。注意：插件代码已加载进进程，真正撤销执行权限需要重启 —— 停用后本页会显示「已停止 · 代码驻留」。'
      : '对应账户会立即标为停用并从候选中移除；已有别名绑定保留，不会被删除。',
    confirmText: '停用',
    danger: runtime,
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

/**
 * 打开账号列表。
 *
 * 这是运行时插件**唯一**的登录入口：账号是容器，登录挂在账号上。
 * 不再提供"不指定账号的登录" —— 那种入口在多账号下必然指向隐式的 default。
 */
function openAccounts(p: PluginSummary): void {
  accountsFor.value = p;
}

/**
 * 复制环境变量值。
 *
 * `navigator.clipboard` 在非 HTTPS 下可能不可用（本机 127.0.0.1 属安全上下文，
 * 一般没问题），失败时退化为"选中提示"—— 而不是静默什么都不发生，
 * 那会让人反复点按钮。
 */
async function copyText(text: string): Promise<void> {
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

async function onInstalled(): Promise<void> {
  await load();
}

async function onUninstalled(): Promise<void> {
  await load();
}

/**
 * 卡片主操作（`plugin-status.ts` 决定）。
 *
 * 不在这里 `v-if` 组合状态：那样改一处状态语义就要改两个文件，
 * 而漏改的那个文件会安静地给出错误的按钮。
 */
function runPrimary(p: PluginSummary): void {
  const s = statusOfPlugin(p);
  switch (s.primaryAction) {
    case 'enable': openEnable(p); break;
    case 'accounts': openAccounts(p); break;
    case 'view_restart_guide': copyText(RESTART_COMMAND); break;
    case 'view_error': copyText(p.loadError ?? ''); break;
    case 'restart_then_uninstall': copyText(RESTART_COMMAND); break;
    /**
     * 「重新安装」没有可自动完成的动作 —— 它需要人重新选文件。
     * 所以这里打开安装抽屉，而不是弹一句"请重新安装"。
     */
    case 'reinstall': installing.value = true; break;
    default: break;
  }
}

function primaryLabel(p: PluginSummary): string {
  const s = statusOfPlugin(p);
  switch (s.primaryAction) {
    case 'enable': return '启用';
    case 'accounts': return '账号';
    case 'view_restart_guide': return '重启指引';
    case 'view_error': return '复制错误';
    case 'restart_then_uninstall': return '重启指引';
    case 'reinstall': return '重新安装';
    default: return '操作';
  }
}

/** 该卡片是否要显示"卸载"按钮：只有运行时插件能卸载（声明式是仓库文件） */
function canUninstall(p: PluginSummary): boolean {
  return isRuntime(p);
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">插件管理</h1>
        <p class="page-sub">
          把本机已登录工具的订阅包装成上游。默认<strong>全部停用</strong>，逐个显式启用。
          <span class="counts">
            可用 {{ counts.ready }} · 待登录 {{ counts.loaded_no_credential }}
            · 待重启 {{ counts.awaiting_restart }}
          </span>
        </p>
      </div>
      <div class="head-actions">
        <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
        <AppButton variant="primary" :disabled="busy" @click="installing = true">+ 安装插件</AppButton>
      </div>
    </header>

    <!-- REQ-12：有变更待重启时的全局横幅。空集合时整块消失，不留空白警告 -->
    <div v-if="banner" class="banner" role="status">
      <p class="banner__title">! {{ banner.title }}</p>
      <p class="banner__detail">{{ banner.detail }}</p>
      <p class="env-row">
        <code class="env">{{ RESTART_COMMAND }}</code>
        <AppButton variant="subtle" @click="copyText(RESTART_COMMAND)">复制命令</AppButton>
      </p>
    </div>

    <!-- 加载失败独立汇总：与待重启横幅分开，文案不出现"重启能修好" ── -->
    <div v-if="failedBanner" class="banner banner--bad" role="status">
      <p class="banner__title banner__title--bad">✕ {{ failedBanner.title }}</p>
      <p class="banner__detail">{{ failedBanner.detail }}</p>
    </div>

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

    <!-- REQ-20：按状态筛选 -->
    <div class="filters">
      <button
        :class="['chip-btn', { 'is-on': filterState === null }]"
        @click="filterState = null"
      >全部 {{ plugins.length }}</button>
      <button
        v-for="s in ALL_STATES"
        :key="s"
        :class="['chip-btn', `tone-${toneOf(s)}`, { 'is-on': filterState === s }]"
        :disabled="counts[s] === 0 && filterState !== s"
        @click="filterState = filterState === s ? null : s"
      >{{ labelOf(s) }} {{ counts[s] }}</button>
    </div>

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
        <p class="env-row">
          <code class="env">{{ RESTART_COMMAND }}</code>
          <AppButton variant="subtle" @click="copyText(RESTART_COMMAND)">复制命令</AppButton>
        </p>
        <p v-if="enableResult.requiredEnv" class="card__hint">
          环境变量 <span class="mono">{{ enableResult.requiredEnv }}</span>
          <strong>是可选的</strong>（授权已进数据库，界面就是主路径）。
        </p>
        <p class="card__hint">重启服务后，再回到本页登录。</p>
      </div>

      <p class="card__hint">{{ enableResult.nextStep }} —— 需要到「智能路由」手工建立别名绑定。</p>
      <div v-if="enableResult.modelsAvailable.length > 0" class="chips">
        <span v-for="m in enableResult.modelsAvailable" :key="m" class="chip mono">{{ m }}</span>
      </div>

      <!--
        目录没建起来：插件声明了模型，但这份清单还没写进目录。
        此时「智能路由」的模型下拉是空的，人会以为插件没装好。
        直接给出唯一要做的那一步（去点刷新），比让他自己猜要快得多。
      -->
      <p v-if="enableResult.catalogReady === false && enableResult.modelsAvailable.length > 0" class="card__hint">
        模型目录还没同步 —— 「智能路由」里暂时选不到模型。
        去「模型目录」页点一次「刷新」即可，不必重启。
      </p>
    </div>

    <div v-if="loading && plugins.length === 0" class="hint">正在加载…</div>
    <div v-else-if="plugins.length === 0" class="card empty">
      <p class="empty__title">没有已注册的插件</p>
      <p class="card__hint">
        点右上角「+ 安装插件」上传一个 .mjs；也可以把清单显式放进本机插件目录。
        不会自动扫描发现。
      </p>
    </div>
    <div v-else-if="visible.length === 0" class="card empty">
      <p class="empty__title">该状态下没有插件</p>
      <AppButton variant="ghost" @click="filterState = null">显示全部</AppButton>
    </div>

    <div v-else class="cards">
      <article
        v-for="p in visible"
        :key="p.id"
        :class="['card', 'plugin', `plugin--${toneOf(statusOfPlugin(p).state)}`, { 'plugin--rt': isRuntime(p) }]"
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
            <span
              :class="['tag', `tag--${toneOf(statusOfPlugin(p).state)}`]"
              :title="statusOfPlugin(p).hint"
            >{{ statusOfPlugin(p).label }}</span>
          </div>
        </div>

        <dl class="kv">
          <!-- 运行时插件加载失败：必须显示原因，否则"启用不了"无从判断 -->
          <template v-if="isRuntime(p) && p.loadError && p.state === 'load_failed'">
            <dt>加载失败</dt>
            <dd class="err-inline mono">{{ p.loadError }}</dd>
          </template>
          <!-- REQ-21：清单被外部改过 —— 与"代码坏了"是两件事，必须分开说 -->
          <template v-if="p.manifestModified">
            <dt>清单</dt>
            <dd class="warn-inline">被外部修改过（数据库记录的指纹与磁盘不一致）</dd>
          </template>
          <template v-if="isRuntime(p) && p.providers && p.providers.length > 0">
            <dt>Provider</dt>
            <dd>
              <span v-for="pr in p.providers" :key="pr" class="path mono">{{ pr }}</span>
            </dd>
          </template>
          <!--
            D-41：账号概况必须摆在这里。
            卡片原先只说「未登录 / 可用」，那是在描述**插件**；
            而真正需要登录的是**账号**。多账号时"未登录"甚至可能是错的 ——
            两个账号里有一个已登录，插件整体就算有凭据。
          -->
          <template v-if="isRuntime(p) && p.present">
            <dt>账号</dt>
            <dd>
              <span v-if="(p.accountCount ?? 0) === 0" class="muted">还没有账号</span>
              <span v-else class="mono">
                {{ p.accountCount }} 个 · 已登录 {{ p.loggedInCount ?? 0 }} 个
              </span>
              <span v-if="(p.accountCount ?? 0) > 0 && (p.loggedInCount ?? 0) === 0" class="warn-inline">
                还没有任何账号登录 —— 请求会返回未登录
              </span>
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
          <AppButton
            v-if="statusOfPlugin(p).primaryAction && statusOfPlugin(p).primaryAction !== 'enable'"
            variant="subtle"
            :disabled="busy"
            @click="runPrimary(p)"
          >{{ primaryLabel(p) }}</AppButton>
          <!--
            不再单独给一个「账号」按钮：主操作已经是「账号」。
            两个按钮做同一件事会让"哪个才是登录入口"变成猜谜。
          -->
          <AppButton
            v-if="statusOfPlugin(p).primaryAction === 'enable'"
            variant="primary"
            :disabled="busy"
            @click="openEnable(p)"
          >启用</AppButton>
          <AppButton
            v-if="p.codeLoaded"
            variant="danger"
            :disabled="busy"
            @click="disable(p)"
          >停用</AppButton>
          <AppButton
            v-if="canUninstall(p) && (p.present || p.state === 'missing_on_disk')"
            variant="danger"
            :disabled="busy"
            @click="uninstalling = p"
          >卸载</AppButton>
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

          <!--
            这一段是本次必须说清的：授权已进数据库，重启后自动加载。
            原先写的是"去改 RUNTIME_PLUGINS"，那条指引在 REQ-10 之后是错的。
          -->
          <p v-if="isRuntime(draft.plugin)" class="card__hint">
            授权会写进数据库。若代码尚未加载，启用后本页会显示「已启用 · 待重启」——
            <strong>重启后自动加载</strong>，无需修改环境变量。代码已加载时，启用后还需登录一次。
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

    <!-- 账号列表（D-37）：每个账号独立登录 / 登出 / 启停 / 删除 -->
    <PluginAccountList
      v-if="accountsFor"
      :plugin="accountsFor"
      @close="accountsFor = null"
      @changed="onLoginChanged"
    />

    <!-- 安装抽屉 -->
    <PluginInstallDrawer
      v-if="installing"
      @close="installing = false"
      @installed="onInstalled"
    />

    <!-- 卸载确认 -->
    <PluginUninstallDialog
      v-if="uninstalling"
      :plugin="uninstalling"
      @close="uninstalling = null"
      @uninstalled="onUninstalled"
    />
  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 680px; line-height: 1.7; }
.page-sub strong { color: var(--fg-2); }
.counts { display: block; margin-top: var(--s-3); color: var(--fg-4); }
.head-actions { display: flex; gap: var(--s-4); align-items: center; }

/* REQ-12：待重启横幅。用警告色而不是错误色 —— 这不是故障，是"还没生效" */
.banner {
  padding: var(--s-5); margin-bottom: var(--s-5);
  background: color-mix(in srgb, var(--warn) 8%, var(--card));
  border: 1px solid var(--warn); border-left: 3px solid var(--warn); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7;
}
.banner__title { font-weight: 600; color: var(--warn); margin-bottom: var(--s-3); }
.banner__detail { color: var(--fg-3); }
/* 加载失败：用错误色而不是警告色 —— 它不是"还没生效"，是"没能生效" */
.banner--bad {
  background: color-mix(in srgb, var(--bad) 8%, var(--card));
  border-color: var(--bad);
}
.banner__title--bad { color: var(--bad); }

.notice {
  padding: var(--s-5); margin-bottom: var(--s-6);
  background: var(--card); border: 1px solid var(--border); border-left: 3px solid var(--neon-dim);
  border-radius: var(--r-md); font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7;
}
.notice strong { color: var(--fg-2); }

.filters { display: flex; flex-wrap: wrap; gap: var(--s-3); margin-bottom: var(--s-5); }
.chip-btn {
  padding: 3px var(--s-4); border-radius: var(--r-sm);
  border: 1px solid var(--border-light); background: transparent;
  color: var(--fg-3); font-family: inherit; font-size: var(--t-2xs); cursor: pointer;
}
.chip-btn:disabled { opacity: 0.45; cursor: default; }
.chip-btn.is-on { border-color: var(--neon); color: var(--neon); }
.chip-btn.tone-warn { color: var(--warn); }
.chip-btn.tone-ok { color: var(--ok); }
.chip-btn.tone-bad { color: var(--bad); }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.card__title { font-size: var(--t-md); font-weight: 600; color: var(--fg); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.result { margin-bottom: var(--s-6); }
.result__line { font-size: var(--t-sm); color: var(--fg-2); margin: var(--s-3) 0; }
.chips { display: flex; flex-wrap: wrap; gap: var(--s-3); margin-top: var(--s-4); }
.chip { padding: 2px var(--s-4); border: 1px solid var(--border-light); border-radius: var(--r-sm); font-size: var(--t-sm); color: var(--fg-2); }

.cards { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--s-5); }
.plugin { display: flex; flex-direction: column; }
/* 卡片左边框按状态着色：一眼能扫出"有几张是待重启/驻留" */
.plugin--ok { border-left: 3px solid var(--ok); }
.plugin--warn { border-left: 3px solid var(--warn); }
.plugin--bad { border-left: 3px solid var(--bad); }
.plugin--off { border-left: 3px solid var(--border-light); }
.plugin__head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-4); }
.plugin__name { font-size: var(--t-md); color: var(--fg); }
.plugin__ver { font-size: var(--t-sm); margin-top: var(--s-2); }
.tag { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); white-space: nowrap; }
.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--warn { color: var(--warn); border-color: var(--warn); }
.tag--bad { color: var(--bad); border-color: var(--bad); }
.tag--off { color: var(--fg-4); }
/* 运行时插件用告警色：它执行代码，视觉上不能与声明式同档 */
.tag--rt { color: var(--warn); border-color: var(--warn); }
.tag--decl { color: var(--fg-4); }
.tags { display: flex; gap: var(--s-3); align-items: center; }
.pill {
  font-size: var(--t-2xs); padding: 1px var(--s-3); border-radius: var(--r-sm);
  border: 1px solid var(--border-light); color: var(--fg-2); white-space: nowrap;
}
.pill--rt { color: var(--warn); border-color: var(--warn); }
.err-inline { color: var(--bad); word-break: break-all; }
.warn-inline { color: var(--warn); }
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
.plugin__actions { margin-top: auto; display: flex; justify-content: flex-end; gap: var(--s-3); flex-wrap: wrap; }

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
