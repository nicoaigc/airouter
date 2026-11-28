<script setup lang="ts">
/**
 * 卸载确认框（REQ-15 / D-68）。
 *
 * ── 为什么不用通用的 confirm()，而要单独一个组件 ──
 * 通用确认框只有一行 `detail`，而卸载有**四条**必须逐条列出的后果
 * （删目录、处置账户、删凭据、代码驻留需重启）。
 * 挤成一段文字会让人扫过去就点确认 —— 尤其"已登录凭据会被删除，
 * 重装后需重新登录"这条，事后才发现的代价最大。
 *
 * ── 代码驻留时要额外勾选 ──
 * `codeStillLoaded` 时要求勾选"我知道需要重启才能完全撤销"。
 * 不强制这一步的话，界面说"已卸载"而代码还在跑，使用者以为
 * 执行权限已经撤销了 —— 那是 D-32 同一类谎报。
 *
 * ── 「同时删除账户」默认勾选（D-68）──
 * 旧实现强制保留账户，理由是保住别名绑定。但保留之后**没有任何清理入口**
 * （插件一卸载，账户删除端点就 404，供应商页又把它判成只读），
 * 于是账户连同它的目录条目永久卡在库里 —— 这就是"豆包删了但数据还在"。
 * 现在默认删，并把「会连带删掉几条绑定」写成明确的数字：
 * 取消勾选时那句话反过来变成"绑定保留，但账户永久留库且无法清理"。
 */
import { computed, ref } from 'vue';
import { api, ApiError, type PluginSummary, type PluginUninstallResult } from '../api/client';
import AppButton from '../components/AppButton.vue';
import { toast } from '../state/ui';
import AppCheckbox from './AppCheckbox.vue';

const props = defineProps<{ plugin: PluginSummary }>();
const emit = defineEmits<{ close: []; uninstalled: [result: PluginUninstallResult] }>();

const busy = ref(false);
const error = ref<string | null>(null);
/** 代码驻留时的额外确认（REQ-15 的第 ④ 条） */
const restartAcknowledged = ref(false);
/** D-68：默认删账户。想保留路由配置的人可以取消 */
const removeAccounts = ref(true);

/**
 * 代码是否真的还在进程里。
 *
 * 取 `codeLoaded` 而不是 `codeResident`：`codeResident` 的语义是
 * "已卸载但 entry 还留着"，而这个对话框是在**卸载之前**打开的 ——
 * 此刻要看的是"代码是不是正跑着"。两个字段在这里恰好都指向同一件事，
 * 但用错那个会让未来某次改动悄悄改变勾选条件。
 */
const codeStillLoaded = computed(() => props.plugin.codeLoaded);

/** 该插件下有几个账户 —— 决定「同时删除账户」那一行要不要出现 */
const accountCount = computed(() => props.plugin.accountCount ?? 0);

const canConfirm = computed(
  () => !busy.value && (!codeStillLoaded.value || restartAcknowledged.value),
);

async function confirmUninstall(): Promise<void> {
  if (!canConfirm.value) return;
  busy.value = true;
  error.value = null;
  try {
    const r = await api.pluginUninstall(props.plugin.id, removeAccounts.value);
    toast(r.message, r.codeStillLoaded ? 'info' : 'ok', 8000);
    emit('uninstalled', r);
    emit('close');
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
    <aside class="dialog" role="dialog" aria-modal="true" aria-label="卸载插件">
      <header class="dialog__head">
        <h2 class="dialog__title">卸载 {{ plugin.id }}？</h2>
        <p class="dialog__sub">这会：</p>
      </header>

      <div class="dialog__body">
        <ol class="consequences">
          <li>
            删除目录 <span class="mono">plugins/runtime/{{ plugin.id }}/</span>
            —— <strong>不可撤销</strong>
          </li>
          <li>
            <template v-if="removeAccounts">
              <strong>删除它的账户</strong>及其别名绑定（路由时不再有任何候选）
            </template>
            <template v-else>
              停用它的账户，<strong>别名绑定保留</strong>（路由时会被跳过）
            </template>
          </li>
          <li>
            <strong>删除已登录凭据</strong> —— 重装后需要重新登录
          </li>
          <li v-if="codeStillLoaded">
            代码仍在内存中运行，<strong>需重启才完全撤销</strong>执行权限
          </li>
        </ol>

        <!--
          账户处置：只在真有账户时出现。
          没有账户还摆一个"删除 0 个账户"的勾选框，会让人以为
          这里藏着别的东西没勾。
        -->
        <div v-if="accountCount > 0" class="choice">
          <AppCheckbox
            v-model="removeAccounts"
            :label="`同时删除账户（${accountCount} 个）`"
          />
          <p v-if="removeAccounts" class="choice__hint choice__hint--danger">
            账户与它下面的<b>别名绑定会一起删除，不可恢复</b>。
            重装后需要重新建账户、重新绑定、重新登录。
          </p>
          <p v-else class="choice__hint">
            账户会保留并停用，别名绑定不动 —— 重装后绑定立刻能用。
            但<b>账户会留在供应商页且无法删除</b>（插件托管只读），
            模型目录里的旧条目也会一直挂在那里。
          </p>
        </div>

        <div v-if="codeStillLoaded" class="warn-box">
          <p>
            <strong>该插件代码仍在内存中运行。</strong>
            账户会被停用、不会再被选路，但执行权限要重启后才真正撤销。
          </p>
          <AppCheckbox v-model="restartAcknowledged" label="我知道需要重启才能完全撤销" />
        </div>

        <div v-if="error" class="err" role="alert">{{ error }}</div>
      </div>

      <footer class="dialog__foot">
        <AppButton variant="ghost" @click="emit('close')">取消</AppButton>
        <AppButton variant="danger" :disabled="!canConfirm" :loading="busy" @click="confirmUninstall">
          卸载
        </AppButton>
      </footer>
    </aside>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgb(0 0 0 / 0.6); z-index: 160; display: grid; place-items: center; }
.dialog {
  width: min(480px, calc(100% - var(--s-8)));
  background: var(--card); border: 1px solid var(--bad); border-radius: var(--r-lg);
  display: flex; flex-direction: column;
}
.dialog__head { padding: var(--s-6); border-bottom: 1px solid var(--border); }
.dialog__title { font-size: var(--t-lg); font-weight: 600; color: var(--bad); }
.dialog__sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-3); }
.dialog__body { padding: var(--s-6); }
.dialog__foot {
  display: flex; justify-content: flex-end; gap: var(--s-4);
  padding: var(--s-6); border-top: 1px solid var(--border);
}

.consequences { display: flex; flex-direction: column; gap: var(--s-3); font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7; padding-left: var(--s-6); }
.consequences li { list-style: decimal; }
.consequences strong { color: var(--fg); }

.mono { font-family: var(--font); font-size: var(--t-sm); word-break: break-all; }

/* ── 账户处置选项 ── */
.choice {
  margin-top: var(--s-5);
  padding: var(--s-5);
  border: 1px solid var(--border-light);
  border-radius: var(--r-md);
  background: var(--elevated);
}
.choice__hint {
  margin-top: var(--s-3);
  font-size: var(--t-sm);
  color: var(--fg-3);
  line-height: 1.7;
}
/* 删除分支要让人真的读进去：用 --bad 而不是 --warn —— 这是不可恢复的 */
.choice__hint--danger { color: var(--fg-2); }
.choice__hint--danger b { color: var(--bad); }
.choice__hint b { color: var(--fg); }

.warn-box {
  padding: var(--s-5); margin-top: var(--s-5);
  border: 1px solid var(--warn); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7;
}
.warn-box strong { color: var(--warn); }

.err {
  padding: var(--s-4); margin-top: var(--s-5);
  border: 1px solid var(--bad); border-radius: var(--r-md);
  color: var(--bad); font-size: var(--t-sm); line-height: 1.7;
}
</style>
