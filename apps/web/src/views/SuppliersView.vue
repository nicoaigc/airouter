<script setup lang="ts">
/**
 * 供应商管理（对应原型 P3）。
 *
 * 一个设计决定：**Key 的添加与查看放在抽屉里，不单独开页**。
 * 理由：Key 属于账户，脱离账户看 Key 列表没有意义（同名的 Key 分不清是谁的）。
 * 抽屉让"账户 → 它的 Key"这个从属关系在界面上就成立。
 */
import { onMounted, ref, computed } from 'vue';
import {
  api, ApiError, type AccountRow, type AccountKeyView, type AccountCircuitPolicy,
} from '../api/client';
import { confirm, toast } from '../state/ui';
import AppButton from '../components/AppButton.vue';
import DataTable, { type Column } from '../components/DataTable.vue';

const rows = ref<AccountRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

/* 新建/编辑弹窗 */
const formOpen = ref(false);
const editing = ref<AccountRow | null>(null);

/** 全局默认值的展示副本；真正的"使用默认"由 customCircuit=false 表达 */
const DEFAULT_CIRCUIT: AccountCircuitPolicy = {
  enabled: true,
  transientFreezeSeconds: 60,
  failureThreshold: 10,
  escalationFreezeSeconds: 3600,
  successThreshold: 1,
};
const form = ref({
  name: '',
  providerType: 'openai_compatible',
  openaiBaseUrl: '',
  anthropicBaseUrl: '',
  customCircuit: false,
  circuit: { ...DEFAULT_CIRCUIT },
});
const saving = ref(false);
const formError = ref<string | null>(null);

/* Key 抽屉 */
const drawerAccount = ref<AccountRow | null>(null);
const keys = ref<AccountKeyView[]>([]);
const keysLoading = ref(false);
const keysError = ref<string | null>(null);
const newKey = ref('');
const keyAlias = ref('');
const addingKey = ref(false);

const columns: Column[] = [
  { key: 'name', label: '名称', width: '1.2fr' },
  { key: 'providerType', label: '类型', width: '1.3fr' },
  { key: 'openaiBaseUrl', label: 'Base URL', width: '2fr' },
  { key: 'keyCount', label: 'KEY', width: '70px', align: 'right' },
  { key: 'circuitPolicy', label: '熔断', width: '90px' },
  { key: 'status', label: '状态', width: '90px' },
  { key: 'actions', label: '操作', width: '220px', align: 'right' },
];

/**
 * 插件账户由插件管理页托管（D-38）：名单、通道、槽位、占位 Key 都由
 * 插件清单与登录流程决定，这里只展示，不给任何写入口。
 * 两个判定取并集：`plugin_provider` 可能为空（老数据/声明式插件账户）。
 */
function isPluginManaged(row: AccountRow): boolean {
  return row.providerType.startsWith('plugin:') || row.pluginProvider != null;
}

const pluginCount = computed(() => rows.value.filter(isPluginManaged).length);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    rows.value = await api.listSuppliers();
  } catch (e) {
    // 错误如实展示，不吞掉 —— 空表格和"接口挂了"必须能区分
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function openCreate(): void {
  editing.value = null;
  form.value = {
    name: '', providerType: 'openai_compatible', openaiBaseUrl: '', anthropicBaseUrl: '',
    customCircuit: false, circuit: { ...DEFAULT_CIRCUIT },
  };
  formError.value = null;
  formOpen.value = true;
}

function openEdit(row: AccountRow): void {
  editing.value = row;
  form.value = {
    name: row.name,
    providerType: row.providerType,
    openaiBaseUrl: row.openaiBaseUrl ?? '',
    anthropicBaseUrl: row.anthropicBaseUrl ?? '',
    customCircuit: row.circuitPolicy !== null,
    circuit: { ...DEFAULT_CIRCUIT, ...(row.circuitPolicy ?? {}) },
  };
  formError.value = null;
  formOpen.value = true;
}

async function submitForm(): Promise<void> {
  formError.value = null;
  saving.value = true;
  try {
    const payload: Record<string, unknown> = {
      name: form.value.name.trim(),
      providerType: form.value.providerType.trim(),
    };
    // 空字符串要转成 null，而不是传 '' —— 后端会把 '' 当非法 URL 拒掉
    payload.openaiBaseUrl = form.value.openaiBaseUrl.trim() || null;
    payload.anthropicBaseUrl = form.value.anthropicBaseUrl.trim() || null;

    /**
     * null = 清除配置回到全局默认；对象 = 整组覆盖。
     * 不做逐字段 patch：五个参数是一组策略，只改其中一个却沿用旧值
     * 最容易造成"我以为改了、其实没生效"的错觉。
     */
    if (form.value.customCircuit) {
      const c = form.value.circuit;
      type NumericKey = 'transientFreezeSeconds' | 'failureThreshold'
        | 'escalationFreezeSeconds' | 'successThreshold';
      const fields: Array<[NumericKey, number, number]> = [
        ['transientFreezeSeconds', 1, 86400],
        ['failureThreshold', 1, 1000],
        ['escalationFreezeSeconds', 1, 86400],
        ['successThreshold', 1, 100],
      ];
      for (const [key, min, max] of fields) {
        const v = c[key];
        if (!Number.isInteger(v) || v < min || v > max) {
          formError.value = `熔断参数「${key}」需为 ${min}–${max} 之间的整数`;
          return;
        }
      }
      payload.circuitPolicy = { ...c };
    } else {
      payload.circuitPolicy = null;
    }

    if (editing.value) {
      await api.patchSupplier(editing.value.accountPk, payload);
      toast('已保存', 'ok');
    } else {
      await api.createSupplier(payload);
      toast('已创建', 'ok');
    }
    formOpen.value = false;
    await load();
  } catch (e) {
    // 表单内的错误就地显示，不用 toast —— 使用者要边看字段边改
    formError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    saving.value = false;
  }
}

async function toggleStatus(row: AccountRow): Promise<void> {
  try {
    if (row.status === 'active') {
      await api.disableSupplier(row.accountPk);
      toast(`已停用「${row.name}」`, 'ok');
    } else {
      await api.enableSupplier(row.accountPk);
      toast(`已启用「${row.name}」`, 'ok');
    }
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

async function remove(row: AccountRow): Promise<void> {
  /**
   * 删除必须写清连带影响。删账户会级联删掉它的 Key、别名绑定与目录项，
   * 而界面上只显示"删账户"三个字时，使用者不会预期到路由会一起消失。
   */
  const ok = await confirm({
    title: `删除账户「${row.name}」？`,
    detail: row.keyCount > 0
      ? `该账户下有 ${row.keyCount} 个 Key，删除后它们的密钥一并失效。任何指向该账户的别名绑定也会被移除 —— 相关别名可能因此失去全部候选。`
      : '任何指向该账户的别名绑定都会被移除 —— 相关别名可能因此失去全部候选。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;

  try {
    const r = await api.deleteSupplier(row.accountPk);
    toast(r.removedBindings > 0 ? `已删除，同时移除 ${r.removedBindings} 个别名绑定` : '已删除', 'ok');
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

/* ── Key 抽屉 ────────────────────────────────────────────── */

async function openKeys(row: AccountRow): Promise<void> {
  drawerAccount.value = row;
  keys.value = [];
  keysError.value = null;
  newKey.value = '';
  keyAlias.value = '';
  await loadKeys(row.accountPk);
}

async function loadKeys(accountPk: string): Promise<void> {
  keysLoading.value = true;
  keysError.value = null;
  try {
    keys.value = await api.listKeys(accountPk);
  } catch (e) {
    keysError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    keysLoading.value = false;
  }
}

async function addKey(): Promise<void> {
  const acc = drawerAccount.value;
  if (!acc || !newKey.value.trim()) return;
  addingKey.value = true;
  try {
    await api.addKey(acc.accountPk, {
      secret: newKey.value.trim(),
      alias: keyAlias.value.trim() || null,
    });
    // 立即清空输入：密钥不该在界面上停留
    newKey.value = '';
    keyAlias.value = '';
    toast('已添加', 'ok');
    await loadKeys(acc.accountPk);
    await load(); // 刷新列表里的 Key 计数
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  } finally {
    addingKey.value = false;
  }
}

async function toggleKey(k: AccountKeyView): Promise<void> {
  const acc = drawerAccount.value;
  if (!acc) return;
  try {
    keys.value = k.status === 'active'
      ? await api.disableKey(k.keyPk)
      : await api.enableKey(k.keyPk);
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

async function removeKey(k: AccountKeyView): Promise<void> {
  const acc = drawerAccount.value;
  if (!acc) return;
  const ok = await confirm({
    title: '删除这把 Key？',
    detail: '删除后无法恢复，需要重新录入。若这是该账户下唯一的 Key，该账户将不再可用。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteKey(k.keyPk);
    toast('已删除', 'ok');
    await loadKeys(acc.accountPk);
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

const activeCount = computed(() => rows.value.filter((r) => r.status === 'active').length);
const drawerKeyCount = computed(() => keys.value.filter((k) => k.status === 'active').length);
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">供应商</h1>
        <p class="page-sub">
          {{ rows.length }} 个账户 · {{ activeCount }} 个启用中
          <template v-if="pluginCount > 0"> · {{ pluginCount }} 个插件托管（只读）</template>
        </p>
      </div>
      <AppButton variant="primary" @click="openCreate">新建账户</AppButton>
    </header>

    <DataTable
      :columns="columns"
      :rows="rows"
      row-key="accountPk"
      :loading="loading"
      :error="error"
      empty-text="还没有供应商账户"
      empty-hint="点右上角「新建账户」开始。至少配一个 base URL 才能使用。"
      @retry="load"
    >
      <template #circuitPolicy="{ row }">
        <span v-if="(row as unknown as AccountRow).circuitPolicy === null" class="muted">默认</span>
        <span v-else-if="!(row as unknown as AccountRow).circuitPolicy!.enabled" class="badge badge--off">
          已关闭
        </span>
        <span v-else class="badge badge--custom">自定义</span>
      </template>

      <template #status="{ row }">
        <span :class="['badge', (row as unknown as AccountRow).status === 'active' ? 'badge--ok' : 'badge--off']">
          {{ (row as unknown as AccountRow).status === 'active' ? '启用' : '停用' }}
        </span>
      </template>

      <template #providerType="{ row }">
        <div class="type-cell">
          <span class="mono">{{ (row as unknown as AccountRow).providerType }}</span>
          <span
            v-if="isPluginManaged(row as unknown as AccountRow)"
            class="badge badge--plugin"
          >插件托管 · 只读</span>
          <span
            v-if="(row as unknown as AccountRow).pluginProvider"
            class="type-cell__channel mono"
          >{{ (row as unknown as AccountRow).pluginProvider }}</span>
        </div>
      </template>

      <template #openaiBaseUrl="{ row }">
        <span class="mono">{{ (row as unknown as AccountRow).openaiBaseUrl ?? '—' }}</span>
      </template>

      <template #actions="{ row }">
        <div v-if="isPluginManaged(row as unknown as AccountRow)" class="readonly-hint">
          在「插件管理」中维护
        </div>
        <div v-else class="row-actions">
          <AppButton variant="subtle" @click="openKeys(row as unknown as AccountRow)">Keys</AppButton>
          <AppButton variant="subtle" @click="openEdit(row as unknown as AccountRow)">编辑</AppButton>
          <AppButton variant="subtle" @click="toggleStatus(row as unknown as AccountRow)">
            {{ (row as unknown as AccountRow).status === 'active' ? '停用' : '启用' }}
          </AppButton>
          <AppButton variant="subtle" class="danger-text" @click="remove(row as unknown as AccountRow)">删除</AppButton>
        </div>
      </template>
    </DataTable>

    <!-- 新建 / 编辑 -->
    <div v-if="formOpen" class="overlay" @click.self="formOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="账户表单">
        <h2 class="dialog__title">{{ editing ? '编辑账户' : '新建账户' }}</h2>

        <label class="field">
          <span class="field__label">名称</span>
          <input v-model="form.name" class="input" placeholder="如 modelscope" />
        </label>

        <label class="field">
          <span class="field__label">供应商类型</span>
          <input v-model="form.providerType" class="input" placeholder="openai_compatible" />
        </label>

        <label class="field">
          <span class="field__label">OpenAI Base URL</span>
          <input v-model="form.openaiBaseUrl" class="input" placeholder="https://api.example.com/v1" />
          <span class="field__hint">带不带 /v1 都可以，网关会自动补全或去重</span>
        </label>

        <label class="field">
          <span class="field__label">Anthropic Base URL</span>
          <input v-model="form.anthropicBaseUrl" class="input" placeholder="（可选）" />
          <span class="field__hint">两个都填时，同一账户可同时服务两种协议</span>
        </label>

        <label class="field check-field">
          <input v-model="form.customCircuit" type="checkbox" />
          <span class="field__label">为此账户自定义熔断策略</span>
        </label>
        <p v-if="!form.customCircuit" class="field__hint">
          不勾选则使用全局默认：首次失败冻结 60 秒，连续 10 次升级为 1 小时。
        </p>

        <div v-if="form.customCircuit" class="circuit-box">
          <label class="field check-field">
            <input v-model="form.circuit.enabled" type="checkbox" />
            <span class="field__label">启用熔断</span>
          </label>
          <p v-if="!form.circuit.enabled" class="field__hint">
            关闭后该账户的 Key 不再因失败被冻结，上游故障时会持续重试。
            仅适合"宁可多试几次"的供应商。
          </p>

          <div class="circuit-grid">
            <label class="field">
              <span class="field__label">瞬时故障冻结（秒）</span>
              <input v-model.number="form.circuit.transientFreezeSeconds" class="input" type="number" min="1" max="86400" step="1" />
              <span class="field__hint">首次失败冻结时长，退避按 1/2/4/8 倍递增</span>
            </label>
            <label class="field">
              <span class="field__label">升级阈值（次）</span>
              <input v-model.number="form.circuit.failureThreshold" class="input" type="number" min="1" max="1000" step="1" />
              <span class="field__hint">连续失败达到后直接按封顶时长冻结</span>
            </label>
            <label class="field">
              <span class="field__label">升级后冻结（秒）</span>
              <input v-model.number="form.circuit.escalationFreezeSeconds" class="input" type="number" min="1" max="86400" step="1" />
              <span class="field__hint">退避上限，最长 24 小时</span>
            </label>
            <label class="field">
              <span class="field__label">恢复所需成功（次）</span>
              <input v-model.number="form.circuit.successThreshold" class="input" type="number" min="1" max="100" step="1" />
              <span class="field__hint">半开探测连续成功这么多次才完全恢复</span>
            </label>
          </div>
        </div>

        <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>

        <div class="dialog__actions">
          <AppButton variant="ghost" @click="formOpen = false">取消</AppButton>
          <AppButton variant="primary" :loading="saving" @click="submitForm">
            {{ editing ? '保存' : '创建' }}
          </AppButton>
        </div>
      </div>
    </div>

    <!-- Key 抽屉 -->
    <div v-if="drawerAccount" class="overlay" @click.self="drawerAccount = null">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="账户 Key 管理">
        <header class="drawer__head">
          <div>
            <h2 class="drawer__title">{{ drawerAccount.name }}</h2>
            <p class="drawer__sub">{{ drawerKeyCount }} 个启用中的 Key</p>
          </div>
          <AppButton variant="ghost" @click="drawerAccount = null">关闭</AppButton>
        </header>

        <div class="drawer__body">
          <div class="add-key">
            <input
              v-model="newKey"
              class="input"
              type="password"
              placeholder="粘贴上游 API Key"
              autocomplete="off"
            />
            <input v-model="keyAlias" class="input" placeholder="备注（可选）" />
            <AppButton variant="primary" :loading="addingKey" :disabled="!newKey.trim()" @click="addKey">
              添加
            </AppButton>
          </div>

          <p class="hint">
            密钥明文存在本机数据库（D-17），列表中只显示前缀与末 4 位。添加后无法再查看原文。
          </p>

          <div v-if="keysError" class="form-error" role="alert">{{ keysError }}</div>
          <p v-else-if="keysLoading" class="hint">正在加载…</p>
          <p v-else-if="keys.length === 0" class="hint">该账户还没有 Key，添加后才能参与选路。</p>

          <ul v-else class="key-list">
            <li v-for="k in keys" :key="k.keyPk" class="key-item">
              <div class="key-item__main">
                <span class="mono key-item__masked">{{ k.masked }}</span>
                <span v-if="k.alias" class="key-item__alias">{{ k.alias }}</span>
                <span :class="['badge', k.status === 'active' ? 'badge--ok' : 'badge--off']">
                  {{ k.status === 'active' ? '启用' : '停用' }}
                </span>
              </div>
              <div class="key-item__actions">
                <AppButton variant="subtle" @click="toggleKey(k)">
                  {{ k.status === 'active' ? '停用' : '启用' }}
                </AppButton>
                <AppButton variant="subtle" class="danger-text" @click="removeKey(k)">删除</AppButton>
              </div>
            </li>
          </ul>
        </div>
      </aside>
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

.badge {
  display: inline-block;
  padding: 1px var(--s-3);
  border-radius: var(--r-xs);
  font-size: var(--t-xs);
  border: 1px solid transparent;
}
.badge--ok {
  color: var(--ok);
  border-color: color-mix(in srgb, var(--ok) 35%, transparent);
  background: color-mix(in srgb, var(--ok) 10%, transparent);
}
.badge--off { color: var(--fg-3); border-color: var(--border-light); }
.badge--plugin { color: var(--neon); border-color: var(--neon); white-space: nowrap; }
.badge--custom { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent); white-space: nowrap; }
.muted { color: var(--fg-4); font-size: var(--t-sm); }

.check-field { display: flex; align-items: center; gap: var(--s-3); }
.check-field .field__label { margin: 0; }
.check-field input { accent-color: var(--neon); }
.circuit-box {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--border); border-radius: var(--r-md); background: var(--elevated);
}
.circuit-box > .field:first-child { margin-bottom: var(--s-2); }
.circuit-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--s-4); margin-top: var(--s-5); }
.circuit-grid .field { margin: 0; }
.type-cell { display: flex; flex-direction: column; align-items: flex-start; gap: var(--s-1); }
.type-cell__channel { font-size: var(--t-xs); color: var(--fg-4); }
.readonly-hint { font-size: var(--t-sm); color: var(--fg-4); text-align: right; }

.mono { font-family: var(--font); font-size: var(--t-sm); color: var(--fg-2); }

.row-actions { display: flex; gap: var(--s-1); justify-content: flex-end; }
.danger-text { color: var(--bad); }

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


.form-error {
  font-size: var(--t-sm);
  color: var(--bad);
  background: color-mix(in srgb, var(--bad) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  border-radius: var(--r-md);
  padding: var(--s-4);
  margin-top: var(--s-4);
}

.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(560px, 100%);
  background: var(--card);
  border-left: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
}

.drawer__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: var(--s-6);
  border-bottom: 1px solid var(--border);
}
.drawer__title { font-size: var(--t-lg); font-weight: 600; }
.drawer__sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-1); }

.drawer__body { flex: 1; overflow-y: auto; padding: var(--s-6); }

.add-key { display: grid; grid-template-columns: 1.4fr 1fr auto; gap: var(--s-3); margin-bottom: var(--s-5); }

.hint { font-size: var(--t-xs); color: var(--fg-4); line-height: 1.6; margin-bottom: var(--s-5); }

.key-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-3); }

.key-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  padding: var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--elevated);
}

.key-item__main { display: flex; align-items: center; gap: var(--s-4); min-width: 0; }
.key-item__masked { font-size: var(--t-sm); }
.key-item__alias { font-size: var(--t-xs); color: var(--fg-3); }
.key-item__actions { display: flex; gap: var(--s-1); }
</style>
