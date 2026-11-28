<script setup lang="ts">
/**
 * 智能路由（对应原型 P5）。
 *
 * 交互决定：**候选排序用按钮上移/下移，不做拖拽**。
 * 原型是拖拽，但拖拽在这个场景有三个实际问题：
 *  1. 键盘不可用（WCAG 要求所有功能可键盘完成）
 *  2. 触控板上拖拽精度差，容易误放到相邻位置
 *  3. 实现拖拽要么引库、要么写一堆 pointer 事件，代价大于收益
 * 上移/下移按钮配合"整租重排"接口，一次点击一个原子请求，
 * 键盘可用，且顺序变化立刻可见。
 */
import { onMounted, ref, computed, watch } from 'vue';
import {
  api, ApiError,
  type AliasRow, type BindingView, type AccountRow, type BindableModelView,
} from '../api/client';
import { confirm, toast } from '../state/ui';
import AppButton from '../components/AppButton.vue';
import AppSelect from '../components/AppSelect.vue';
import AliasUsageBar from '../components/AliasUsageBar.vue';

const aliases = ref<AliasRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

const selected = ref<string | null>(null);
const bindings = ref<BindingView[]>([]);
const bindingsLoading = ref(false);
const bindingsError = ref<string | null>(null);

const accounts = ref<AccountRow[]>([]);

/* 新建别名 */
const aliasFormOpen = ref(false);
const aliasName = ref('');
const aliasSaving = ref(false);
const aliasError = ref<string | null>(null);

/* 新建绑定 */
const bindFormOpen = ref(false);
const bindAccountPk = ref('');
const bindModel = ref('');
const bindSaving = ref(false);
const bindError = ref<string | null>(null);

/**
 * 所选账户的**可选模型**（FR-28：下线模型不在其中）。
 *
 * ── 为什么不能共用一个"全局模型清单"──
 * 同一个 `gpt-5` 可能在三个账户里都存在，但只有 A 账户真的开通了它。
 * 拿全量目录当候选，等于让人挑一个"别的账户才有"的模型名，
 * 绑上去之后选路走到这个账户必然 404 —— 而这要等真实请求才会暴露。
 * 所以清单必须**跟着账户变**，且只能来自该账户自己的目录。
 */
const modelOptions = ref<BindableModelView[]>([]);
const modelsLoading = ref(false);
const modelsError = ref<string | null>(null);
/** 目录为空时允许手填（有 Key 但还没同步过目录的账户是常态） */
const manualModel = ref(false);

async function loadModels(accountPk: string): Promise<void> {
  modelOptions.value = [];
  modelsError.value = null;
  manualModel.value = false;
  if (accountPk === '') return;
  modelsLoading.value = true;
  try {
    const r = await api.bindableModels(accountPk);
    modelOptions.value = r.data;
    /**
     * 目录为空 → 直接切到手填，而不是给一个空下拉。
     * 空下拉在界面上与"加载失败"长得一样，人会以为卡住了；
     * 而真实原因多半是"这个账户还没同步过模型目录"，
     * 手填是唯一能继续往下走的路。
     */
    if (r.data.length === 0) manualModel.value = true;
  } catch (e) {
    modelsError.value = e instanceof ApiError ? e.display : String(e);
    manualModel.value = true;
  } finally {
    modelsLoading.value = false;
  }
}

/**
 * 切账户就重拉模型清单，并把已选的模型清掉。
 *
 * 清掉是必要的：A 账户的 `gpt-5` 在 B 账户里可能不存在，
 * 留着旧值会让人以为"我选了 B 账户的 gpt-5"，实际绑的是一个 B 没有的模型。
 */
watch(bindAccountPk, (next) => {
  bindModel.value = '';
  void loadModels(next);
});


async function loadAliases(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    aliases.value = await api.listAliases();
    if (!selected.value && aliases.value.length > 0) {
      await select(aliases.value[0]!.alias);
    }
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

async function loadAccounts(): Promise<void> {
  try {
    accounts.value = await api.listSuppliers();
  } catch {
    // 账户列表拉不到只影响"新建绑定"的下拉，不阻断主流程
    accounts.value = [];
  }
}

/**
 * 别名消耗（D-67）已移到右侧 `AliasUsageBar`，且口径固定「本地当天」。
 *
 * 不放在左侧别名导航里：260px 宽的一行再塞消耗数字，别名必然被挤成
 * 省略号，路由反而看不全。左侧只负责选人，右侧显示所选别名的上下文。
 */
onMounted(async () => {
  await Promise.all([loadAliases(), loadAccounts()]);
});

async function select(alias: string): Promise<void> {
  selected.value = alias;
  bindingsLoading.value = true;
  bindingsError.value = null;
  try {
    bindings.value = await api.listBindings(alias);
  } catch (e) {
    bindingsError.value = e instanceof ApiError ? e.display : String(e);
    bindings.value = [];
  } finally {
    bindingsLoading.value = false;
  }
}

async function createAlias(): Promise<void> {
  aliasError.value = null;
  if (!aliasName.value.trim()) {
    aliasError.value = '别名不能为空';
    return;
  }
  aliasSaving.value = true;
  try {
    await api.createAlias({ alias: aliasName.value.trim() });
    toast('别名已创建', 'ok');
    aliasFormOpen.value = false;
    aliasName.value = '';
    await loadAliases();
    await select(aliasName.value || aliases.value[aliases.value.length - 1]!.alias);
  } catch (e) {
    aliasError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    aliasSaving.value = false;
  }
}

async function removeAlias(a: AliasRow): Promise<void> {
  const ok = await confirm({
    title: `删除别名「${a.alias}」？`,
    detail: a.bindingCount > 0
      ? `该别名下有 ${a.bindingCount} 个候选绑定，会一并删除。使用这个模型名的客户端将立即收到 404。`
      : '该别名下没有绑定。删除后使用这个模型名的客户端将立即收到 404。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    const r = await api.deleteAlias(a.alias);
    toast(r.removedBindings > 0 ? `已删除，移除 ${r.removedBindings} 个绑定` : '已删除', 'ok');
    if (selected.value === a.alias) selected.value = null;
    await loadAliases();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

function openBindForm(): void {
  const first = accounts.value.find((a) => a.status === 'active');
  bindAccountPk.value = first?.accountPk ?? '';
  bindModel.value = '';
  bindError.value = null;
  modelOptions.value = [];
  modelsError.value = null;
  manualModel.value = false;
  bindFormOpen.value = true;
  /**
   * 默认选中第一个 active 账户时要**主动拉一次**模型清单 ——
   * `watch` 只在值变化时触发，而这里很可能"本来就是那个账户"，
   * 不补这一次就会出现"下拉是空的、必须手动切一下账户才出内容"。
   */
  if (bindAccountPk.value !== '') void loadModels(bindAccountPk.value);
}

async function addBinding(): Promise<void> {
  const alias = selected.value;
  if (!alias) return;
  bindError.value = null;
  if (!bindAccountPk.value) {
    bindError.value = '请选择一个账户';
    return;
  }
  const model = bindModel.value.trim();
  if (!model) {
    bindError.value = manualModel.value ? '请填真实模型名' : '请选择一个模型';
    return;
  }
  bindSaving.value = true;
  try {
    await api.addBinding(alias, {
      accountPk: bindAccountPk.value,
      realModel: model,
    });
    toast('已添加候选', 'ok');
    bindFormOpen.value = false;
    await select(alias);
    await loadAliases();
  } catch (e) {
    bindError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    bindSaving.value = false;
  }
}

/**
 * 上移 / 下移：把整个顺序数组发给后端，一次请求完成重排。
 *
 * 不做"改单个 priority"的请求，因为那会在并发或中途失败时留下
 * 半新半旧的 priority，表现成"顺序时对时错"。
 */
async function move(index: number, direction: -1 | 1): Promise<void> {
  const alias = selected.value;
  if (!alias) return;
  const target = index + direction;
  if (target < 0 || target >= bindings.value.length) return;

  const order = bindings.value.map((b) => b.bindingPk);
  const a = order[index]!;
  const b = order[target]!;
  order[index] = b;
  order[target] = a;

  // 乐观更新：先改本地，再发请求。失败则回滚。
  const snapshot = [...bindings.value];
  const reordered = order.map((pk) => bindings.value.find((x) => x.bindingPk === pk)!);
  bindings.value = reordered.map((x, i) => ({ ...x, priority: (i + 1) * 10 }));

  try {
    bindings.value = await api.reorderBindings(alias, order);
  } catch (e) {
    bindings.value = snapshot;
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

async function removeBinding(b: BindingView): Promise<void> {
  const alias = selected.value;
  if (!alias) return;
  const isLast = bindings.value.length === 1;
  const ok = await confirm({
    title: `移除候选「${b.accountName} / ${b.realModel}」？`,
    detail: isLast
      ? '这是该别名最后一个候选。移除后，请求该模型名会直接返回 404 —— 不会自动切到别处。'
      : '移除后该候选不再参与选路，请求会自动落到剩余候选的第一个。',
    confirmText: '移除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteBinding(b.bindingPk);
    toast('已移除', 'ok');
    await select(alias);
    await loadAliases();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

const activeAlias = computed(() => aliases.value.find((a) => a.alias === selected.value) ?? null);
const activeAccountCount = computed(() => accounts.value.filter((a) => a.status === 'active').length);

/**
 * 下拉选项。原模板用 `<option v-for>`，非原生下拉需要数组，
 * 所以在 computed 里映射 —— 每次 accounts / modelOptions 变化会自动重算，
 * 等价于原来 v-for 的响应性。
 */
const accountOptions = computed(() =>
  accounts.value
    .filter((a) => a.status === 'active')
    .map((a) => ({ value: a.accountPk, label: `${a.name}（${a.keyCount} Key）` })),
);

const modelSelectOptions = computed(() =>
  modelOptions.value.map((m) => ({
    value: m.realModel,
    /* 展示名与真实名不同时并列给出 —— 绑定时填的是后者的值 */
    label: m.displayName && m.displayName !== m.realModel
      ? `${m.displayName}（${m.realModel}）`
      : m.realModel,
  })),
);
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">智能路由</h1>
        <p class="page-sub">
          模型别名 → 候选列表。请求按顺序尝试，前一个失败才走下一个。
        </p>
      </div>
      <AppButton variant="primary" @click="aliasFormOpen = true; aliasName = ''; aliasError = null">
        新建别名
      </AppButton>
    </header>

    <div class="split">
      <!-- 别名列 -->
      <aside class="panel panel--left">
        <p class="panel__label">模型别名</p>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <p v-else-if="loading" class="hint">加载中…</p>
        <p v-else-if="aliases.length === 0" class="hint">
          还没有别名。别名是客户端请求时填的 <code>model</code> 值。
        </p>
        <ul v-else class="alias-list">
          <li v-for="a in aliases" :key="a.alias">
            <button
              :class="['alias-item', { 'is-active': selected === a.alias }]"
              @click="select(a.alias)"
            >
              <span class="alias-item__name">{{ a.alias }}</span>
              <span class="alias-item__count">{{ a.bindingCount }}</span>
            </button>
            <AppButton variant="subtle" class="alias-item__del danger-text" @click="removeAlias(a)">
              删除
            </AppButton>
          </li>
        </ul>
      </aside>

      <!-- 候选区 -->
      <div class="panel panel--right">
        <template v-if="selected">
          <div class="panel__head">
            <div>
              <h2 class="panel__title">{{ selected }}</h2>
              <p class="panel__sub">
                {{ bindings.length }} 个候选
                <span v-if="activeAlias?.status !== 'active'" class="badge badge--off">别名已停用</span>
              </p>
            </div>
            <AppButton variant="primary" @click="openBindForm">添加候选</AppButton>
          </div>

          <AliasUsageBar :alias="selected" />

          <p v-if="bindingsError" class="form-error" role="alert">{{ bindingsError }}</p>
          <p v-else-if="bindingsLoading" class="hint">加载中…</p>

          <div v-else-if="bindings.length === 0" class="empty">
            <p class="empty__title">这个别名还没有候选</p>
            <p class="empty__hint">
              请求 <code>{{ selected }}</code> 会返回 404。点「添加候选」把账户和真实模型名绑上来。
            </p>
          </div>

          <ol v-else class="bind-list">
            <li v-for="(b, i) in bindings" :key="b.bindingPk" class="bind-item">
              <span class="bind-item__rank">{{ i + 1 }}</span>
              <div class="bind-item__main">
                <p class="bind-item__account">{{ b.accountName }}</p>
                <p class="bind-item__model mono">{{ b.realModel }}</p>
              </div>
              <span :class="['badge', b.status === 'active' ? 'badge--ok' : 'badge--off']">
                {{ b.status === 'active' ? '启用' : '停用' }}
              </span>
              <div class="bind-item__actions">
                <AppButton
                  variant="subtle"
                  :disabled="i === 0"
                  aria-label="上移一位"
                  title="上移一位"
                  @click="move(i, -1)"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                    <polyline points="18 15 12 9 6 15" />
                  </svg>
                </AppButton>
                <AppButton
                  variant="subtle"
                  :disabled="i === bindings.length - 1"
                  aria-label="下移一位"
                  title="下移一位"
                  @click="move(i, 1)"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </AppButton>
                <AppButton variant="subtle" class="danger-text" @click="removeBinding(b)">移除</AppButton>
              </div>
            </li>
          </ol>
        </template>

        <div v-else class="empty">
          <p class="empty__title">从左边选一个别名</p>
          <p class="empty__hint">或者先新建一个别名。</p>
        </div>
      </div>
    </div>

    <!-- 新建别名 -->
    <div v-if="aliasFormOpen" class="overlay" @click.self="aliasFormOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="新建别名">
        <h2 class="dialog__title">新建别名</h2>
        <label class="field">
          <span class="field__label">别名（客户端请求时填的 model 值）</span>
          <input v-model="aliasName" class="input" placeholder="如 claude-sonnet" @keyup.enter="createAlias" />
        </label>
        <p v-if="aliasError" class="form-error" role="alert">{{ aliasError }}</p>
        <div class="dialog__actions">
          <AppButton variant="ghost" @click="aliasFormOpen = false">取消</AppButton>
          <AppButton variant="primary" :loading="aliasSaving" @click="createAlias">创建</AppButton>
        </div>
      </div>
    </div>

    <!-- 添加候选 -->
    <div v-if="bindFormOpen" class="overlay" @click.self="bindFormOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="添加候选">
        <h2 class="dialog__title">添加候选到「{{ selected }}」</h2>

        <label class="field">
          <span class="field__label">账户</span>
          <AppSelect
            v-model="bindAccountPk"
            placeholder="选择账户"
            aria-label="选择要绑定的账户"
            :options="accountOptions"
          />
          <span v-if="activeAccountCount === 0" class="field__hint field__hint--warn">
            没有启用中的账户。先去「供应商」页建一个并加 Key。
          </span>
        </label>

        <!--
          这里用 div 而不是 label：里面含 <button>（手动填写 / 返回列表），
          而 <button> 嵌在 <label> 里时点它会连带触发 label 的"激活内部控件"，
          表现为点"手动填写"后焦点又被拽回 select、模式看起来没切换。
        -->
        <div class="field">
          <label class="field__label" for="bind-model">真实模型名</label>

          <p v-if="modelsLoading" class="hint">正在读取该账户的模型目录…</p>

          <template v-else-if="!manualModel">
            <AppSelect
              id="bind-model"
              v-model="bindModel"
              placeholder="选择模型"
              aria-label="选择要绑定的模型"
              :options="modelSelectOptions"
            />
            <span class="field__hint">
              {{ modelOptions.length }} 个模型可选，来自该账户已同步的目录。这是发给上游的 model 值，不是别名。
            </span>
            <button type="button" class="link-btn" @click="manualModel = true">
              列表里没有？手动填写
            </button>
          </template>

          <template v-else>
            <input id="bind-model" v-model="bindModel" class="input" placeholder="如 claude-sonnet-4-20250514" />
            <span class="field__hint">这是发给上游的 model 值，不是别名</span>
            <span v-if="modelsError" class="field__hint field__hint--warn">
              读取模型目录失败：{{ modelsError }}。可以手动填写，或先去「模型目录」页刷新。
            </span>
            <span v-else-if="modelOptions.length === 0 && bindAccountPk" class="field__hint field__hint--warn">
              这个账户还没有可绑定的模型 —— 多半是没同步过目录。
              先去「模型目录」页刷新一次，会按账户实际可用的模型自动建好清单。
            </span>
            <button
              v-if="modelOptions.length > 0"
              type="button"
              class="link-btn"
              @click="manualModel = false; bindModel = ''"
            >
              返回从列表选择
            </button>
          </template>
        </div>

        <p v-if="bindError" class="form-error" role="alert">{{ bindError }}</p>

        <div class="dialog__actions">
          <AppButton variant="ghost" @click="bindFormOpen = false">取消</AppButton>
          <AppButton variant="primary" :loading="bindSaving" @click="addBinding">添加</AppButton>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-6);
  margin-bottom: var(--s-8);
}
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); }

.split { display: grid; grid-template-columns: 260px 1fr; gap: var(--s-6); align-items: start; }

.panel {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
  padding: var(--s-6);
  min-height: 320px;
}
.panel__label {
  font-size: var(--t-2xs);
  letter-spacing: 0.1em;
  color: var(--fg-4);
  margin-bottom: var(--s-5);
}
.panel__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-4);
  margin-bottom: var(--s-6);
}
.panel__title { font-size: var(--t-lg); font-weight: 600; }
.panel__sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-1); }

.alias-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-2); }
.alias-list li { display: flex; align-items: center; gap: var(--s-2); }

.alias-item {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-4);
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--t-sm);
  cursor: pointer;
  text-align: left;
  min-width: 0;
}
.alias-item:hover { background: var(--elevated); color: var(--fg); }
.alias-item.is-active {
  background: color-mix(in srgb, var(--neon) 10%, transparent);
  border-color: color-mix(in srgb, var(--neon) 30%, transparent);
  color: var(--neon);
}
.alias-item:focus-visible { outline: 2px solid var(--neon); outline-offset: -2px; }
/* 别名列只留名字 + 候选数：消耗数字已移到右侧，名字不该再被挤成省略号 */
.alias-item__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.alias-item__count { font-size: var(--t-xs); color: var(--fg-4); flex-shrink: 0; }
.alias-item__del { flex-shrink: 0; }

.bind-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-3); }

.bind-item {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  padding: var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--elevated);
}

.bind-item__rank {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: var(--r-xs);
  background: var(--raised);
  font-size: var(--t-xs);
  color: var(--fg-2);
}

.bind-item__main { flex: 1; min-width: 0; }
.bind-item__account { font-size: var(--t-md); color: var(--fg); }
.bind-item__model { font-size: var(--t-xs); color: var(--fg-3); overflow: hidden; text-overflow: ellipsis; }

.bind-item__actions { display: flex; gap: var(--s-1); }

.badge {
  display: inline-block;
  padding: 1px var(--s-3);
  border-radius: var(--r-xs);
  font-size: var(--t-xs);
  border: 1px solid transparent;
  flex-shrink: 0;
}
.badge--ok {
  color: var(--ok);
  border-color: color-mix(in srgb, var(--ok) 35%, transparent);
  background: color-mix(in srgb, var(--ok) 10%, transparent);
}
.badge--off { color: var(--fg-3); border-color: var(--border-light); }

.mono { font-family: var(--font); }

.empty { padding: var(--s-9) var(--s-6); text-align: center; }
.empty__title { font-size: var(--t-md); color: var(--fg-2); margin-bottom: var(--s-3); }
.empty__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.6; }

.hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.6; }

.overlay {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 150;
  padding: var(--s-8);
}
.dialog {
  width: 100%;
  max-width: 480px;
  background: var(--card);
  border: 1px solid var(--border-light);
  border-radius: var(--r-xl);
  padding: var(--s-8);
}
.dialog__title { font-size: var(--t-lg); font-weight: 600; margin-bottom: var(--s-6); }
.dialog__actions { display: flex; justify-content: flex-end; gap: var(--s-4); margin-top: var(--s-8); }

.field { display: block; margin-bottom: var(--s-5); }
.field__label { display: block; font-size: var(--t-sm); color: var(--fg-2); margin-bottom: var(--s-3); }
.field__hint { display: block; font-size: var(--t-xs); color: var(--fg-4); margin-top: var(--s-2); }
.field__hint--warn { color: var(--warn); }


/*
 * select 复用 .input 的盒模型，但要单独补两处：
 * ① `appearance: none` + 自绘箭头 —— 原生下拉箭头在各平台颜色不一致，
 *    暗色主题下常常是深灰压深灰，看着像"这个框不能点"。
 * ② 右侧留 28px 给箭头，否则长模型名会顶到箭头下面。
 */
select.input {
  appearance: none;
  cursor: pointer;
  padding-right: 28px;
  background-image: linear-gradient(45deg, transparent 50%, var(--fg-3) 50%),
    linear-gradient(135deg, var(--fg-3) 50%, transparent 50%);
  background-position: calc(100% - 15px) 15px, calc(100% - 10px) 15px;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
}

/* 行内次级动作（手动填写 / 返回列表）：是按钮但视觉上像链接 */
.link-btn {
  margin-top: var(--s-2);
  padding: 0;
  border: 0;
  background: none;
  color: var(--neon);
  font: inherit;
  font-size: var(--t-xs);
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.link-btn:focus-visible { outline: 2px solid var(--neon); outline-offset: 2px; border-radius: 2px; }

.form-error {
  font-size: var(--t-sm);
  color: var(--bad);
  background: color-mix(in srgb, var(--bad) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  border-radius: var(--r-md);
  padding: var(--s-4);
  margin-top: var(--s-4);
}

.danger-text { color: var(--bad); }
</style>
