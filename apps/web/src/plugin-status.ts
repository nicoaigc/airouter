/**
 * 插件状态 → 展示口径（PRD §3.1 的**唯一**前端来源）。
 *
 * ── 为什么必须是纯映射表，而不是在各组件里 `v-if` 拼状态 ──
 * D-32 的教训：列表说"未启用"、启用接口说"成功"、登录说"未加载"，
 * 三处各算一次，使用者只能在页面之间反复刷新。所以**判定在后端**
 * （`GET /plugins` 的 `state` 字段），前端这里只做 `state → 文案/色调/主操作`。
 *
 * 这条约束的实际含义是：本文件**不得**读 `present` / `authorized` /
 * `codeLoaded` 去自行组合状态。想加一个新状态就得改后端，
 * 而那次改动是显式的、能被评审看见的。
 */

/** 与后端 `PluginState` 逐项对应 */
export type PluginState =
  | 'installed_disabled'
  | 'awaiting_restart'
  | 'loaded_no_credential'
  | 'ready'
  | 'load_failed'
  | 'stopped_code_resident'
  | 'missing_on_disk';

export type Tone = 'off' | 'warn' | 'ok' | 'bad';

/**
 * 卡片主操作。`null` 表示没有单一主操作（给次要按钮组合）
 *
 * ── `login` / `credentials` 为什么合并成 `accounts`（D-41）──
 * 原先这两格是**插件级**动作：点「登录」不指定任何账号，实际隐式登录
 * `default` 槽位。多账号支持之后这就成了结构错误 ——
 * 登录是**账号上的动作**，卡片上再放一个"不指定账号的登录"，
 * 使用者说不清它登的是谁，而它会安静地改 `default` 那个账号。
 *
 * 现在卡片只保留一个「账号」入口，登录一律从账号行发起。
 * 状态仍然区分「未登录」与「已登录」（文案与色调不同），
 * 但两者的下一步动作是同一个：打开账号列表，看看到底哪个账号差凭据。
 */
export type PrimaryAction =
  | 'enable'
  | 'view_restart_guide'
  | 'accounts'
  | 'view_error'
  | 'restart_then_uninstall'
  | 'reinstall'
  | null;

export interface StatusView {
  state: PluginState;
  label: string;
  tone: Tone;
  primaryAction: PrimaryAction;
  /** 悬停/展开时的解释。**只解释事实，不给"能用了"的暗示** */
  hint: string;
}

/**
 * 状态 → 展示。
 *
 * ── 文案铁律（PRD §3.2）──
 * 禁止「安装成功」「已生效」「点击即可使用」。只允许「已安装，重启后生效」。
 * 这里最容易犯的错是把 `loaded_no_credential` 写成「已启用」——
 * 代码在跑但没凭据，任何请求都会 `not_logged_in`，说"已启用"就是谎报。
 */
const TABLE: Record<PluginState, Omit<StatusView, 'state'>> = {
  installed_disabled: {
    label: '已安装 · 未启用',
    tone: 'off',
    primaryAction: 'enable',
    hint: '文件已落盘，但尚未授权执行。代码不会进内存，也不会被选路。',
  },
  awaiting_restart: {
    label: '已启用 · 待重启',
    tone: 'warn',
    primaryAction: 'view_restart_guide',
    hint: '授权已记入数据库，但代码还没加载 —— 现在登录会失败。重启后自动加载。',
  },
  loaded_no_credential: {
    label: '运行中 · 未登录',
    tone: 'ok',
    primaryAction: 'accounts',
    hint: '代码已加载，但没有任何账号拿到凭据。登录是账号上的动作 —— 打开账号列表，'
      + '对具体那个账号发起登录；不登录的话每次请求都会返回未登录。',
  },
  ready: {
    label: '可用',
    tone: 'ok',
    primaryAction: 'accounts',
    hint: '至少一个账号已有凭据。多账号时每个账号各自独立登录；'
      + '能否真正用起来还取决于别名绑定。',
  },
  load_failed: {
    label: '加载失败',
    tone: 'bad',
    primaryAction: 'view_error',
    hint: '代码没能加载。看下面的原因原文 —— 多半是哈希不符或导入报错，与"没启用"是两回事。',
  },
  stopped_code_resident: {
    label: '已停止 · 代码驻留',
    tone: 'warn',
    primaryAction: 'restart_then_uninstall',
    hint: '已撤销授权或已卸载，但代码仍在进程内存里运行。执行权限要重启后才真正撤销。',
  },
  /**
   * 磁盘上没有目录。
   *
   * ── 这个状态的唯一意义是"不要给「启用」按钮" ──
   * 曾经这一格落到 `installed_disabled`，于是界面说「已安装 · 未启用」并递上
   * 一个「启用」按钮；点下去服务端会建出 active 账户并写回 `enabled=true` ——
   * 而磁盘上没有代码可加载，那条授权永远无法兑现，且在界面上无法清理
   * （重启后它不在列表里）。所以 `primaryAction` 必须是"重新安装"，
   * 绝不能是 `enable`。
   */
  missing_on_disk: {
    label: '文件已丢失',
    tone: 'bad',
    primaryAction: 'reinstall',
    hint: '库里有记录但磁盘上没有 plugins/runtime/<id>/，可能被手工删除或卸载不完整。'
      + '请重新安装；或点「卸载」把残留的库记录与账户清理掉。',
  },
};

/** 全部状态（顺序即 UI 筛选顺序，与 PRD §3.1 表格一致） */
export const ALL_STATES: PluginState[] = [
  'ready',
  'loaded_no_credential',
  'awaiting_restart',
  'stopped_code_resident',
  'installed_disabled',
  'missing_on_disk',
  'load_failed',
];

export function labelOf(state: PluginState): string {
  return TABLE[state].label;
}

export function toneOf(state: PluginState): Tone {
  return TABLE[state].tone;
}

export function primaryActionOf(state: PluginState): PrimaryAction {
  return TABLE[state].primaryAction;
}

/** 完整视图。未知 state（后端加了新值、前端没跟上）时退化成"未知状态"而不是抛错 */
export function statusOf(state: string): StatusView {
  const known = TABLE[state as PluginState];
  if (known) return { state: state as PluginState, ...known };
  return {
    state: 'installed_disabled',
    label: '未知状态',
    tone: 'off',
    primaryAction: null,
    hint: `后端返回了前端还不认识的状态 "${state}"，请刷新页面或升级前端。`,
  };
}

/**
 * 顶部横幅的文案（REQ-12）。
 *
 * 数量为 0 时不返回任何东西 —— 调用方据此决定是否渲染横幅。
 * 刻意不返回空白横幅：一个"0 个插件待重启"的警告条会让真正的警告失效。
 */
export function restartBanner(count: number): { title: string; detail: string } | null {
  if (count <= 0) return null;
  return {
    title: `${count} 个插件变更待重启生效`,
    detail:
      '已授权但代码未加载，现在登录会失败。重启后自动加载，无需修改配置文件（授权已写进数据库）。',
  };
}

/**
 * 「加载失败」的独立汇总（与待重启横幅并列、但文案不同）。
 *
 * ── 为什么必须与待重启分开 ──
 * 两者的下一步动作相反：待重启的是"重启就好"，加载失败的是"重启也修不好"
 * （代码坏了、哈希不符、清单被改）。并进同一个横幅，那句话就会暗示重启能修好，
 * 而使用者重启一次之后发现问题依旧、且没有任何新信息。
 *
 * 但完全不汇总也不行：实测构造出过"待重启 0 个、而有一张红色卡片"的页面，
 * 此时顶部一片安静，只有把每张卡片都扫一遍才能发现异常。
 */
export function loadFailedBanner(count: number): { title: string; detail: string } | null {
  if (count <= 0) return null;
  return {
    title: `${count} 个插件加载失败`,
    /* 刻意不出现"重启"二字：重启不会修好坏掉的代码或哈希 */
    detail:
      '这些插件的代码没能加载（哈希不符、清单不合法或导入报错）。请看卡片上的错误原文，'
      + '修好后重新安装会重新固定哈希。',
  };
}

/** 重启命令：只给动作说明，**不承诺界面能帮你重启**（PRD §3.2） */
export const RESTART_COMMAND = 'pnpm dev:local';
