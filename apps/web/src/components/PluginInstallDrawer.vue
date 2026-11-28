<script setup lang="ts">
/**
 * 安装插件抽屉（REQ-07 / REQ-17 / REQ-18 / REQ-19）。
 *
 * ── 第 1 步有两个来源，但只有一条安装链路（D-36）──
 * 「插件市场」从 magpie 社区目录挑一个（服务端下载 index.mjs **及其依赖闭包**），
 * 「手动上传」用于本地已有的单个 .mjs。两者都把
 * `{ filename, contentBase64, files? }` 交给**同一个** preview → review → commit，
 * 不存在"从市场装"这条绕过哈希预检的旁路。
 *
 * 完整哈希、字节数、推断出的 provider、出站域名、CDN 排除项、
 * 以及覆盖时的新旧对比。**必须勾选一次确认**才能点「确认安装」——
 * 不勾就能装的话，那次点击等于"我信任一个我没看过的文件"。
 *
 * ── 为什么把 base64 留在前端（Q-6）──
 * 服务端不建临时上传目录。代价是这份内容要再传一次 commit，
 * 本机传输无感；收益是少一个可写路径的攻击面。
 * 附带好处：commit 时服务端会**重算哈希**并与这里回传的比对，
 * 于是"预览看的是 A、提交的是 B"这条 TOCTOU 被彻底堵掉。
 *
 * ── 覆盖态必须并列展示新旧 ──
 * REQ-18：域名集合变化要逐条标出「新增 / 消失」并加重提示。
 * 域名变化比哈希变化更值得人看一眼 —— 哈希变了只是"代码换了"，
 * 域名变了意味着"这段代码会把你的 token 发到另一个地方"。
 */
import { computed, onMounted, ref } from 'vue';
import {
  api, ApiError,
  type MarketplaceEntry, type MarketplaceFetchResult,
  type PluginInstallPreview, type PluginInstallResult, type PluginEnableResult,
  type PluginPackageFile,
} from '../api/client';
import AppButton from '../components/AppButton.vue';
import PluginMarketplacePicker from '../components/PluginMarketplacePicker.vue';
import { toast } from '../state/ui';
import AppCheckbox from './AppCheckbox.vue';
import AppFilePicker from './AppFilePicker.vue';

const emit = defineEmits<{ close: []; installed: [result: PluginInstallResult] }>();

/**
 * 从「检查更新」直接带包名进来（D-62）。
 *
 * ── 为什么它只是"预填"，不是"一键升级" ──
 * 带进来的只有包名，仍需走完整的 fetch → preview → 勾选 → commit：
 * 升级时必须看清新的哈希、依赖变了哪些、出站域名有没有新增。
 * 直接 commit 等于用一次点击同意一份没看过的代码，而升级恰恰是
 * 最可能夹带变化的时刻（改了域名才最值得被看见）。
 */
const props = defineProps<{ initialPackage?: string }>();

/** 上限与后端同源（REQ-03）。前端先拦是为了不让用户白等一次上传 */
const MAX_BYTES = 1024 * 1024;

type Step = 'pick' | 'review' | 'done';
type SourceMode = 'market' | 'upload';

const step = ref<Step>('pick');
/** 默认进市场 —— 手动上传降为兜底入口 */
const sourceMode = ref<SourceMode>('market');
/** 市场来源信息：只用于展示，不参与落盘 */
const provenance = ref<MarketplaceFetchResult['provenance'] | null>(null);
const marketPackage = ref('');

/** 第 1 步状态 */
const filename = ref('');
const contentBase64 = ref('');
const fileBytes = ref(0);
const pickError = ref<string | null>(null);
/**
 * 入口之外的同目录依赖（D-38）。市场来源会有内容，手动上传恒为空。
 * 这份 base64 与入口一样留在前端、不落临时目录；commit 时再传一次，
 * 服务端逐文件重算 sha256 并与预检页展示过的值比对。
 */
const packageFiles = ref<PluginPackageFile[]>([]);

/** 第 2 步状态 */
const preview = ref<PluginInstallPreview | null>(null);
const loading = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);

/** 可编辑字段 */
const idDraft = ref('');
const versionDraft = ref('1.0.0');
const providersDraft = ref('');
const acknowledged = ref(false);
const overwrite = ref(false);

const result = ref<PluginInstallResult | null>(null);

/** D-38：完成态的「立即启用」—— 装完不必再等服务重启 */
const activating = ref(false);
const activated = ref<PluginEnableResult | null>(null);
const activateError = ref<string | null>(null);

/**
 * 这里的 `acknowledgedCode: true` 不是绕过知情同意：
 * 上一页已经把完整 sha256、字节数、provider 与出站域名摆出来并要求勾选，
 * commit 又由服务端重算哈希比对过，落盘的就是被确认过的那份字节。
 * 启用只是把「同意执行这份代码」记录到授权库，随即由服务端就地加载。
 */
async function activateNow(): Promise<void> {
  const r = result.value;
  if (!r) return;
  activating.value = true;
  activateError.value = null;
  try {
    const e = await api.enablePlugin(r.id, [], true);
    activated.value = e;
    if (e.enabled) {
      toast(`已启用 ${r.id}，代码已加载，无需重启`, 'ok');
    } else {
      activateError.value = e.note ?? '代码未能就地加载，需要重启服务';
    }
    /* 让插件页重新拉列表：状态应从「待重启」变成「已加载」 */
    emit('installed', r);
  } catch (e2) {
    activateError.value = errText(e2);
  } finally {
    activating.value = false;
  }
}

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * 读文件 → base64。
 *
 * 用 `FileReader.readAsDataURL` 而不是手写 `btoa(String.fromCharCode(...))`：
 * 后者对含非 Latin-1 字节的文件会抛栈溢出（`String.fromCharCode` 参数上限），
 * 而插件源码里出现中文注释是常事 —— 那个错误的报错信息完全指不到真因。
 */
function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      /* dataURL 形如 `data:application/javascript;base64,XXXX`，去掉头部 */
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : '');
    };
    reader.readAsDataURL(file);
  });
}

async function onPick(file: File): Promise<void> {
  /* 清除动作传 undefined：只清文件名与错误，不动已选内容 */
  if (!file) {
    filename.value = '';
    pickError.value = null;
    return;
  }
  pickError.value = null;

  /**
   * 前端拦两道，但**都不是安全边界**（后端会再校验一遍）：
   * ① 扩展名 —— 使用者选了 .zip 时不往上传递，直接说清
   * ② 体积 —— 1 MiB 上限来自 REQ-03，先拦能省掉一次白等的上传
   */
  if (!file.name.toLowerCase().endsWith('.mjs')) {
    pickError.value = `插件入口必须是 .mjs（magpie 插件），你选的是 "${file.name}"；多文件包请从插件市场安装`;
    return;
  }
  if (file.size === 0) {
    pickError.value = `文件 "${file.name}" 是 0 字节`;
    return;
  }
  if (file.size > MAX_BYTES) {
    pickError.value =
      `文件 ${humanBytes(file.size)} 超过 1 MiB 上限，不做截断，请自行精简`;
    return;
  }

  try {
    contentBase64.value = await readAsBase64(file);
    filename.value = file.name;
    fileBytes.value = file.size;
  } catch (e) {
    pickError.value = errText(e);
  }
}

/**
 * 市场选中 → 下载源码 → 交给同一条预检链路。
 *
 * `pluginMarketplaceFetch` 只读不写：它返回的是一份 base64 源码和本次下载的
 * sha256/来源。这里**不把它的哈希当成已验证事实**，仍让 preview 重新扫描，
 * 再让 commit 重算哈希 —— 与手动上传完全相同的两道校验。
 */
async function onPickMarket(entry: MarketplaceEntry): Promise<void> {
  await fetchByPackage(entry.package);
}

/**
 * 按包名下载并预检。
 *
 * 与 `onPickMarket` 是同一件事，只是不需要先有一个目录条目对象 ——
 * 「检查更新」只带回包名（它比对的是本机清单里记的来源，不再查目录）。
 * 抽出来而不是复制一份：这里任何一个字段忘了赋，预检就会拿旧值去比对哈希，
 * 而报错会是"内容已变化"，把人引向完全错误的方向。
 */
async function fetchByPackage(pkg: string): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const r = await api.pluginMarketplaceFetch(pkg);
    contentBase64.value = r.contentBase64;
    filename.value = r.filename;
    fileBytes.value = r.bytes;
    /** 依赖闭包每个都带本次下载的 sha256，但预检页会再算一遍并以此为准 */
    packageFiles.value = r.files;
    provenance.value = r.provenance;
    marketPackage.value = r.package;
    versionDraft.value = /^\d/.test(r.version) ? r.version : '1.0.0';
    await runPreview();
  } catch (e) {
    error.value = errText(e);
  } finally {
    loading.value = false;
  }
}

/**
 * 带包名进来时自动下载并预检。
 *
 * 放在 `onMounted` 而不是 `setup` 顶层：下载会发网络请求，
 * 在 setup 同步阶段启动会让组件首次渲染时 `loading` 还是 false，
 * 出现一帧"空白的选择页"再跳成预检页。
 */
onMounted(() => {
  if (props.initialPackage) void fetchByPackage(props.initialPackage);
});

async function runPreview(): Promise<void> {
  if (!contentBase64.value) return;
  loading.value = true;
  error.value = null;
  try {
    const p = await api.pluginInstallPreview({
      filename: filename.value,
      contentBase64: contentBase64.value,
      ...(packageFiles.value.length > 0 ? { files: packageFiles.value } : {}),
    });
    /** 以预检页实际展示的哈希为准，不沿用市场下载响应里的值 */
    if (packageFiles.value.length > 0) {
      const byName = new Map(p.files.map((f) => [f.name, f.sha256]));
      packageFiles.value = packageFiles.value.map((f) => ({
        ...f,
        sha256: byName.get(f.name) ?? f.sha256,
      }));
    }
    preview.value = p;
    idDraft.value = p.id;
    providersDraft.value = p.providers.join(', ');
    step.value = 'review';
  } catch (e) {
    error.value = errText(e);
  } finally {
    loading.value = false;
  }
}

/** 手工 provider（REQ-17）：逗号分隔，去空 */
const manualProviders = computed<string[]>(() =>
  providersDraft.value.split(',').map((s) => s.trim()).filter((s) => s !== ''),
);

/**
 * 能否提交。
 *
 * 五个条件缺一不可，其中两处最容易做错：
 * ① 必须勾选「我已看过」—— 不带勾的提交等于"信任一个没看过的文件"
 * ② 覆盖时必须显式确认 —— 覆盖 = 撤销此前的执行授权（REQ-08）
 */
const canCommit = computed(() => {
  const p = preview.value;
  if (!p || busy.value) return false;
  /** 服务端已经算出"缺依赖 / 引用了装不了的路径 / 没有 provider"时不能提交 */
  if (!p.canCommit) return false;
  if (!acknowledged.value) return false;
  if (idDraft.value.trim() === '') return false;
  if (manualProviders.value.length === 0) return false;
  if (p.exists && !overwrite.value) return false;
  return true;
});

/** id 改动后的即时校验（REQ-04 允许改，改了要重新校验） */
const idHint = computed<string | null>(() => {
  const p = preview.value;
  if (!p) return null;
  const v = idDraft.value.trim();
  if (v === '') return 'id 不能为空';
  if (/^(runtime|readme)$/i.test(v)) return '这是保留名（runtime / readme），换一个';
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(v)) {
    return '只允许小写字母/数字/点/下划线/连字符，且不能以符号开头';
  }
  /* 改了 id 之后 exists 就不再适用 —— 提示需要重新预检更诚实 */
  if (v !== p.id) return '改过 id：覆盖检测仍针对原 id，如已存在同名插件请重新预检';
  return null;
});

async function submit(): Promise<void> {
  const p = preview.value;
  if (!p || !canCommit.value) return;
  busy.value = true;
  error.value = null;
  try {
    const r = await api.pluginInstall({
      filename: filename.value,
      contentBase64: contentBase64.value,
      id: idDraft.value.trim(),
      sha256: p.sha256,
      files: packageFiles.value,
      ...(manualProviders.value.length > 0 ? { providers: manualProviders.value } : {}),
      version: versionDraft.value.trim() || '1.0.0',
      /**
       * 来源只在**市场来源**时回传（D-62）。
       *
       * 服务端据此把 `origin` 写进清单，日后更新检查才知道去比对哪个上游。
       * 手装的文件没有上游，回传一个编出来的包名会让检查去比对别人的代码 ——
       * 那比"无法检查"糟得多，因为结论看起来确凿。
       */
      ...(sourceMode.value === 'market' && marketPackage.value
        ? {
            package: marketPackage.value,
            ...(provenance.value?.channel ? { channel: provenance.value.channel } : {}),
            ...(/^\d/.test(versionDraft.value) ? { npmVersion: versionDraft.value } : {}),
          }
        : {}),
      ...(p.exists && overwrite.value ? { overwrite: true } : {}),
    });
    result.value = r;
    step.value = 'done';
    toast(`已安装 ${r.id}，点「立即启用并生效」即可使用`, 'info', 8000);
    emit('installed', r);
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

function backToPick(): void {
  step.value = 'pick';
  preview.value = null;
  acknowledged.value = false;
  overwrite.value = false;
  idDraft.value = '';
  providersDraft.value = '';
  provenance.value = null;
  marketPackage.value = '';
  packageFiles.value = [];
  error.value = null;
}

function switchMode(mode: SourceMode): void {
  sourceMode.value = mode;
  error.value = null;
  pickError.value = null;
  contentBase64.value = '';
  filename.value = '';
  fileBytes.value = 0;
  packageFiles.value = [];
}

function close(): void {
  emit('close');
}
</script>

<template>
  <div class="overlay" @click.self="close">
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="安装插件">
      <header class="drawer__head">
        <div>
          <h2 class="drawer__title">
            {{ step === 'pick' ? '安装插件' : step === 'review' ? '安装插件 · 预检' : '安装插件 · 完成' }}
          </h2>
          <p class="drawer__sub">
            {{ sourceMode === 'market'
              ? '从 magpie 社区插件目录选择安装；代码与依赖下载后仍需逐项预检，启用时立即生效。'
              : '手动上传单个 .mjs（上限 1 MiB）；预检后仍需确认安装。' }}
          </p>
        </div>
        <AppButton variant="ghost" @click="close">关闭</AppButton>
      </header>

      <div class="drawer__body">
        <div v-if="error" class="err" role="alert">{{ error }}</div>

        <!-- ── 第 1 步：市场选择 / 手动上传 ────────────────── -->
        <template v-if="step === 'pick'">
          <div class="tabs" role="tablist" aria-label="插件来源">
            <button
              type="button" role="tab" class="tabs__b"
              :class="{ 'tabs__b--on': sourceMode === 'market' }"
              :aria-selected="sourceMode === 'market'"
              @click="switchMode('market')"
            >插件市场</button>
            <button
              type="button" role="tab" class="tabs__b"
              :class="{ 'tabs__b--on': sourceMode === 'upload' }"
              :aria-selected="sourceMode === 'upload'"
              @click="switchMode('upload')"
            >手动上传 .mjs</button>
          </div>

          <PluginMarketplacePicker
            v-show="sourceMode === 'market'"
            :busy="loading"
            @select="onPickMarket"
          />

          <template v-if="sourceMode === 'upload'">
            <div class="pick">
              <p class="pick__title">选择 .mjs 文件</p>
              <AppFilePicker
                :file-name="filename"
                accept=".mjs"
                button-text="选择 .mjs"
                placeholder="未选择任何文件"
                @change="onPick"
              />
              <p v-if="filename" class="pick__file">
                已选：<span class="mono">{{ filename }}</span>
                <span class="muted">（{{ humanBytes(fileBytes) }}）</span>
              </p>
              <p v-if="pickError" class="pick__err">{{ pickError }}</p>
            </div>
            <p class="card__hint">
              预检只做静态扫描：读源码里的导出名与 URL，**不会执行这段代码**。
              文件内容留在本页，确认安装时再提交一次，服务端会重算哈希比对。
            </p>
          </template>
        </template>

        <!-- ── 第 2 步：预检结果 ──────────────────────────── -->
        <template v-else-if="step === 'review' && preview">
          <div class="warn-box">
            <p>
              <strong>这段代码将与网关同权限运行。</strong>
              它能读 <span class="mono">process.env</span>、能自己 fetch 任意地址。
              域名白名单只约束它声明的部分，<strong>管不住它自己发起的请求</strong>。
            </p>
          </div>

          <div class="field">
            <label class="field__label" for="install-id">插件 id（可改）</label>
            <input id="install-id" v-model="idDraft" class="input mono" autocomplete="off" />
            <p v-if="idHint" class="field__hint">{{ idHint }}</p>
          </div>

          <div class="field">
            <label class="field__label" for="install-version">版本</label>
            <input id="install-version" v-model="versionDraft" class="input mono" autocomplete="off" />
            <p class="field__hint">默认 1.0.0。不做自动递增 —— 自动改版本号是伪造事实。</p>
          </div>

          <dl class="kv">
            <dt>文件</dt>
            <dd>
              <span class="mono">{{ preview.filename }}</span>
              <span class="muted">· {{ humanBytes(preview.bytes) }}</span>
              <span class="muted">→ 落盘为 index.mjs</span>
            </dd>
            <dt>sha256</dt>
            <dd class="mono hash">{{ preview.sha256 }}</dd>
            <template v-if="preview.files.length > 0">
              <dt>依赖文件</dt>
              <dd class="files">
                <div v-for="f in preview.files" :key="f.name" class="files__row">
                  <span class="path mono">{{ f.name }}</span>
                  <span class="muted">{{ humanBytes(f.bytes) }}</span>
                  <span class="mono hash">{{ f.sha256 }}</span>
                </div>
                <span class="muted">这些文件与入口同权限执行，且每个都钉了哈希</span>
              </dd>
            </template>
            <template v-if="provenance">
              <dt>来源</dt>
              <dd>
                <span class="path mono">{{ marketPackage }}</span>
                <span class="muted">{{ provenance.channel }} · 已下载，尚未落盘</span>
              </dd>
            </template>
            <dt>导出名</dt>
            <dd>
              <span v-if="preview.exportedNames.length === 0" class="muted">未扫描到</span>
              <span v-for="n in preview.exportedNames" :key="n" class="path mono">{{ n }}</span>
            </dd>
            <dt>出站域名</dt>
            <dd>
              <span v-if="preview.hosts.length === 0" class="muted">未扫描到（可能运行时拼接）</span>
              <span v-for="h in preview.hosts" :key="h" class="path mono">{{ h }}</span>
            </dd>
            <template v-if="preview.cdnHosts.length > 0">
              <dt>CDN（排除）</dt>
              <dd>
                <span v-for="h in preview.cdnHosts" :key="h" class="path path--muted mono">{{ h }}</span>
                <span class="muted">多半只是前端 SDK，已从出站白名单排除</span>
              </dd>
            </template>
          </dl>

          <p v-if="provenance" class="card__hint">
            下载自固定源 <span class="mono hash">{{ provenance.url }}</span>。
            哈希以本页为准（服务端在确认安装时会再算一次）；来源固定不代表代码可信，
            下面这些域名与 provider 仍需要你亲自核对。
          </p>

          <div class="field">
            <label class="field__label" for="install-providers">Provider（可纠正，逗号分隔）</label>
            <input
              id="install-providers"
              v-model="providersDraft"
              class="input mono"
              autocomplete="off"
              placeholder="workbuddy-ai"
            />
            <p class="field__hint">
              必须与插件的命名导出对得上（加载器把 <span class="mono">autoclaw-cn</span> 拼成
              <span class="mono">AutoclawCnAuthPlugin</span> 去找）。对不上时加载会"成功"但登录方式恒空。
            </p>
          </div>

          <div v-if="preview.warnings.length > 0" class="warn-box warn-box--mild">
            <p v-for="w in preview.warnings" :key="w">! {{ w }}</p>
          </div>

          <div v-if="preview.blockReasons.length > 0" class="block">
            <p><strong>现在还不能提交。</strong></p>
            <p v-if="preview.blockReasons.includes('install_no_provider')">
              没有推断出任何 provider —— 这不是一个 magpie 插件，或导出名不符合惯例。
              请在上面的 Provider 输入框里手工填写。
            </p>
            <p v-if="preview.blockReasons.includes('install_bad_id')">
              推断出的 id 不合法，请在上面改成小写字母/数字/点/下划线/连字符。
            </p>
            <p v-if="preview.blockReasons.includes('install_reserved_id')">
              推断出的 id 是保留名（runtime / readme），请改一个。
            </p>
            <template v-if="preview.missingDependencies.length > 0">
              <p>
                入口或依赖还引用了这些没下载到的文件：
                <span v-for="d in preview.missingDependencies" :key="d" class="path mono">{{ d }}</span>
                。只装入口会在加载阶段直接失败；请重新从市场获取完整包。
              </p>
            </template>
            <template v-if="preview.unsupportedDependencies.length > 0">
              <p>
                存在本协议装不了的相对引用：
                <span v-for="d in preview.unsupportedDependencies" :key="d" class="path mono">{{ d }}</span>
                。只允许同目录下的裸 .mjs / .json 文件。
              </p>
            </template>
          </div>

          <div v-if="preview.unreferencedDependencies.length > 0" class="warn-box warn-box--mild">
            <p>
              这些依赖文件没有被入口引用，安装后也会被一并落盘并钉哈希：
              <span v-for="d in preview.unreferencedDependencies" :key="d" class="path mono">{{ d }}</span>
              。若不是你预期的文件，请取消安装。
            </p>
          </div>

          <!-- 覆盖态：新旧并列 + 域名差异（REQ-18） -->
          <div v-if="preview.exists" class="exists">
            <p class="exists__title">已存在同名插件 {{ preview.id }}</p>
            <p v-if="preview.existingCorrupted" class="exists__bad">
              现有清单已损坏 —— 覆盖安装可以修复它。
            </p>
            <dl class="kv kv--tight">
              <dt>旧 sha256</dt>
              <dd class="mono">{{ preview.existingSha256 ?? '（清单无哈希）' }}</dd>
              <dt>新 sha256</dt>
              <dd class="mono">{{ preview.sha256 }}</dd>
              <dt>旧域名</dt>
              <dd>
                <span v-if="preview.existingHosts.length === 0" class="muted">无</span>
                <span v-for="h in preview.existingHosts" :key="h" class="path mono">{{ h }}</span>
              </dd>
            </dl>

            <div v-if="preview.hostsAdded.length > 0 || preview.hostsRemoved.length > 0" class="hostdiff">
              <p class="hostdiff__title">域名变化（比哈希变化更该看一眼）</p>
              <p v-for="h in preview.hostsAdded" :key="`a-${h}`" class="hostdiff__add mono">+ {{ h }}</p>
              <p v-for="h in preview.hostsRemoved" :key="`r-${h}`" class="hostdiff__del mono">− {{ h }}</p>
            </div>

            <p class="card__hint">
              覆盖后原有的<strong>执行授权会被撤销</strong>，需要重新启用；且要重启才换成新代码。
              旧代码在重启前仍在内存中运行。
            </p>
            <AppCheckbox v-model="overwrite" label="我知道覆盖会撤销此前的执行授权，并需要重启才换成新代码" />
          </div>

          <AppCheckbox v-model="acknowledged">
            我已看过上面的域名与 provider，同意安装这段会在网关进程里执行的代码
          </AppCheckbox>
        </template>

        <!-- ── 完成态：不跳转、不谎报（REQ-09 / PRD §5.4 / D-38） ── -->
        <template v-else-if="step === 'done' && result">
          <div class="done">
            <p class="done__title">已安装 {{ result.id }}</p>
            <dl class="kv kv--tight">
              <dt>落盘</dt>
              <dd class="mono">plugins/runtime/{{ result.id }}/index.mjs</dd>
              <dt>哈希</dt>
              <dd class="mono hash">{{ result.sha256 }}</dd>
              <dt>Provider</dt>
              <dd>
                <span v-for="pr in result.providers" :key="pr" class="path mono">{{ pr }}</span>
                <span v-if="result.providersSource === 'manual'" class="muted">（人工填写）</span>
              </dd>
              <dt>依赖文件</dt>
              <dd>
                <span v-if="result.files.length === 0" class="muted">无（单文件插件）</span>
                <span v-for="f in result.files" :key="f.name" class="path mono">{{ f.name }}</span>
                <span v-if="result.files.length > 0" class="muted">· 均已钉哈希</span>
              </dd>
            </dl>

            <template v-if="activated?.enabled">
              <div class="warn-box warn-box--mild">
                <p><strong>已生效，无需重启。</strong>代码已加载进进程，供应商记录也已建好；现在可以在本页新增账号并登录。</p>
              </div>
              <p class="card__hint">下一步：① 选一个账号登录　② 到「智能路由」把别名绑定到这个账户</p>
            </template>

            <template v-else>
              <div class="warn-box">
                <template v-if="result.codeStillLoaded">
                  <p><strong>这是覆盖安装，必须重启。</strong>内存中仍是旧版代码，Node 无法卸下已载入的模块；账户已停用，不会再被选路。</p>
                  <p class="card__hint">重启后自动加载新版本，无需修改 RUNTIME_PLUGINS（授权已写进数据库）。</p>
                </template>
                <template v-else>
                  <p><strong>还差一步：启用。</strong>装完只是落盘，代码不会自动执行。</p>
                  <p class="card__hint">
                    点下方按钮立即启用并加载，<strong>无需重启</strong>。沿用上方已核对的哈希与出站域名，
                    服务端会再比对一次授权指纹后才执行。
                  </p>
                </template>
              </div>

              <p v-if="activateError" class="pick__err" role="alert">{{ activateError }}</p>

              <div v-if="!result.codeStillLoaded" class="done__actions">
                <AppButton variant="primary" :loading="activating" @click="activateNow">
                  立即启用并生效
                </AppButton>
              </div>
              <p class="card__hint">也可以稍后在插件列表里点「启用」，效果相同。</p>
            </template>
          </div>
        </template>
      </div>

      <footer class="drawer__foot">
        <template v-if="step === 'pick'">
          <AppButton variant="ghost" @click="close">取消</AppButton>
          <AppButton
            v-if="sourceMode === 'upload'"
            variant="primary"
            :disabled="!contentBase64"
            :loading="loading"
            @click="runPreview"
          >预检</AppButton>
          <span v-else class="foot__hint">点列表里的「预检并安装」继续</span>
        </template>
        <template v-else-if="step === 'review'">
          <AppButton variant="ghost" @click="backToPick">上一步</AppButton>
          <AppButton variant="primary" :disabled="!canCommit" :loading="busy" @click="submit">
            {{ preview?.exists ? '确认覆盖安装' : '确认安装' }}
          </AppButton>
        </template>
        <template v-else>
          <AppButton variant="primary" @click="close">回到列表</AppButton>
        </template>
      </footer>
    </aside>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgb(0 0 0 / 0.6); z-index: 150; }
.drawer {
  position: fixed; top: 0; right: 0; bottom: 0; width: min(600px, 100%);
  background: var(--card); border-left: 1px solid var(--border-light);
  display: flex; flex-direction: column;
}
.drawer__head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-5);
  padding: var(--s-6); border-bottom: 1px solid var(--border);
}
.drawer__title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); }
.drawer__sub { font-size: var(--t-sm); color: var(--fg-4); margin-top: var(--s-2); }
.drawer__body { flex: 1; overflow-y: auto; padding: var(--s-6); }
.drawer__foot {
  display: flex; justify-content: flex-end; gap: var(--s-4);
  padding: var(--s-6); border-top: 1px solid var(--border);
}

.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }
.hash { word-break: break-all; }

.tabs { display: flex; gap: var(--s-2); margin-bottom: var(--s-5); }
.tabs__b {
  padding: var(--s-3) var(--s-5); cursor: pointer;
  background: var(--elevated); border: 1px solid var(--border-light);
  border-radius: var(--r-md); color: var(--fg-3);
  font-family: inherit; font-size: var(--t-sm);
}
.tabs__b--on { color: var(--fg); border-color: var(--neon); }
.foot__hint { align-self: center; font-size: var(--t-sm); color: var(--fg-4); }

.pick {
  padding: var(--s-6); margin-bottom: var(--s-5); text-align: center;
  background: var(--elevated); border: 1px dashed var(--border-light); border-radius: var(--r-md);
}
.pick__title { font-size: var(--t-sm); color: var(--fg-3); margin-bottom: var(--s-4); }
.pick__file { font-size: var(--t-sm); color: var(--fg-2); margin-top: var(--s-4); }
.pick__err { font-size: var(--t-sm); color: var(--bad); margin-top: var(--s-4); line-height: 1.7; }

.field { display: flex; flex-direction: column; gap: var(--s-3); margin-bottom: var(--s-5); }
.field__label { font-size: var(--t-sm); color: var(--fg-3); }
.field__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }

.kv { display: grid; grid-template-columns: 96px 1fr; gap: var(--s-3) var(--s-4); margin: var(--s-5) 0; font-size: var(--t-sm); }
.kv--tight { gap: var(--s-2) var(--s-4); margin: var(--s-4) 0; }
.kv dt { color: var(--fg-4); }
.kv dd { margin: 0; color: var(--fg-2); display: flex; flex-wrap: wrap; gap: var(--s-2); }
.path { padding: 1px var(--s-3); background: var(--elevated); border-radius: var(--r-sm); word-break: break-all; }
.path--muted { color: var(--fg-4); }
.files { flex-direction: column; align-items: flex-start; gap: var(--s-2); }
.files__row { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s-2); width: 100%; }
.files__row .hash { flex: 1 1 240px; min-width: 0; }

.warn-box {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--warn); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7;
}
.warn-box strong { color: var(--warn); }
.warn-box--mild { border-color: var(--border-light); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; margin-top: var(--s-3); }

.block {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--bad); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7;
}
.block strong { color: var(--bad); }

.exists {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--bad); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--fg-2);
}
.exists__title { font-weight: 600; color: var(--bad); margin-bottom: var(--s-3); }
.exists__bad { color: var(--bad); line-height: 1.7; margin-bottom: var(--s-3); }

.hostdiff {
  padding: var(--s-4); margin: var(--s-4) 0;
  background: var(--elevated); border-radius: var(--r-md);
}
.hostdiff__title { font-size: var(--t-sm); color: var(--warn); margin-bottom: var(--s-2); }
.hostdiff__add { color: var(--ok); line-height: 1.8; }
.hostdiff__del { color: var(--bad); line-height: 1.8; }

.grant {
  display: flex; align-items: flex-start; gap: var(--s-4);
  padding: var(--s-4); margin-bottom: var(--s-3);
  background: var(--elevated); border: 1px solid var(--border-light); border-radius: var(--r-md);
  cursor: pointer; font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7;
}
.grant input { accent-color: var(--neon); width: 15px; height: 15px; margin-top: 3px; }
.grant--code { border-color: var(--warn); background: color-mix(in srgb, var(--warn) 8%, var(--elevated)); }

.done__title { font-size: var(--t-md); font-weight: 600; color: var(--ok); margin-bottom: var(--s-4); }
.done__actions { display: flex; gap: var(--s-3); margin-top: var(--s-5); }

.err {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--bad); border-radius: var(--r-lg);
  color: var(--bad); font-size: var(--t-sm); line-height: 1.7;
}
</style>
