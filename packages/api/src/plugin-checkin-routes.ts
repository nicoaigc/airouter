/**
 * 每日自动签到（D-65）：一次调用覆盖**全部**账号，供外部调度器（nexus）驱动。
 *
 * ── 为什么需要这个端点，而不是让调度器逐个打单账号端点 ──
 * 单账号端点要 `accountPk`，而账号是动态的（新登录一个就多一条）。
 * 让 nexus 这类 http 任务去遍历账号，意味着它要先 GET 列表、解析 JSON、
 * 再拼 N 个 URL —— 而它只支持"打一个固定 URL"。
 * 若为此在 nexus 那边写脚本任务，就把"哪些账号、该怎么签"的知识复制到了
 * 网关之外：插件升级改了返回结构，脚本不会跟着变，而失败是静默的。
 *
 * 所以网关自己提供"全都签一遍"的端点，调度器只负责**什么时候调用**。
 *
 * ── 三条不能让步的规矩 ──
 *
 * ① **没有签到钩子的插件直接跳过，不算失败。**
 *    `catpaw` 就没有 `checkin`。把它记成失败会让每天的运行结果永远是
 *    "有 1 个失败"，而真正的失败（token 过期）就此淹没在固定噪音里。
 *
 * ② **`claimed`（本次新签）与 `already`（早已签过）必须分开计数。**
 *    自动签到跑在固定时刻，人需要一眼看出"今天这一轮到底签上了几个"。
 *    合并成一个"成功数"的话，"9 点跑的时候其实昨晚手动签过了"与
 *    "9 点真的签到成功"看起来完全一样 —— 而前者说明调度时间配错了。
 *
 * ③ **单个账号失败不影响其他账号。**
 *    5 个账号里 1 个 token 过期，不该让另外 4 个也签不成。
 *
 * ── 不做重试 ──
 * 与单账号端点同一条理由：签到**改上游状态**，失败可能发生在
 * "上游已受理、响应丢了"之后，重试会得到"今日已领"，
 * 而使用者看到的是"签到失败"。调度器的 `retries` 也应设为 0。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  pluginProviderType,
  runPluginAccountAction,
  type LoadedRuntimePlugin,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import {
  checkinDayOf,
  listAccounts,
  listPluginCheckinResults,
  listPluginCredentials,
  recordPluginCheckinResults,
  type Database,
} from '@airouter/storage';
import { recordCheckinTrace } from './plugin-activity-log';
import { credentialStoreOf } from './plugin-bridge';
import { pluginSlotContext } from './plugin-slot-context';

const P = '/api/v1/admin';

/**
 * `outcome` 的归类。
 *
 * 取值来自 magpie 契约，各家插件用得不完全一致（`autoclaw` 用 `done` 表示
 * "今天已经签过"，`astudio` 用 `done` 表示"当日流水里已有发放"）。
 * 所以**只按语义归类，不改写原值**：结果里同时回 `outcome` 原文与 `class`，
 * 前者供人核对，后者供统计。
 */
export type CheckinClass = 'claimed' | 'already' | 'ineligible' | 'inactive' | 'failed';

export interface CheckinAccountResult {
  pluginId: string;
  accountPk: string;
  accountName: string;
  provider: string;
  ok: boolean;
  /** 插件原始 `outcome`（可能是 null） */
  outcome: string | null;
  class: CheckinClass;
  message: string | null;
  /** 本次新得的积分（插件给了才有） */
  credit?: number;
  latencyMs: number;
}

export interface CheckinSkip {
  pluginId: string;
  reason: 'no_checkin_hook' | 'code_not_loaded' | 'no_accounts' | 'no_credentials';
}

export interface CheckinAllResult {
  /** 本次总共尝试了几个账号 */
  attempted: number;
  /** 归类计数，键恒全在（值为 0 也出现，便于前端直接读） */
  counts: Record<CheckinClass, number>;
  results: CheckinAccountResult[];
  /** 被跳过的插件及原因 —— 不静默跳过，否则"为什么这个号没签"无从回答 */
  skipped: CheckinSkip[];
  /** 没有任何 failed 时为 true */
  allOk: boolean;
  durationMs: number;
}

/**
 * 把插件给的 `outcome` 归类。
 *
 * **未知值按 `failed`，不按 `already`。** 反过来会让"插件升级后返回了新状态"
 * 被静默当成"已签"，人以为一切正常 —— 这是最难发现的一类漏签。
 */
export function classifyOutcome(outcome: string | null, ok: boolean): CheckinClass {
  if (!ok) return 'failed';
  switch (outcome) {
    case 'claimed': return 'claimed';
    /** `done` 两义都等价于"今天不用再签了" */
    case 'done':
    case 'already':
    case 'already_claimed':
      return 'already';
    case 'ineligible': return 'ineligible';
    case 'inactive': return 'inactive';
    default: return 'failed';
  }
}

interface Candidate {
  pluginId: string;
  accountPk: string;
  accountName: string;
  provider: string;
  slot: string;
  plugin: LoadedRuntimePlugin;
}

export interface CheckinRoutesOptions {
  database: Database;
  runtimeRegistry?: RuntimePluginRegistry;
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
  /** 测试注入：跳过真实插件调用 */
  runAction?: typeof runPluginAccountAction;
}

export function registerCheckinRoutes(app: FastifyInstance, opts: CheckinRoutesOptions): void {
  const db = opts.database;
  const runAction = opts.runAction ?? runPluginAccountAction;

  /**
   * 列出所有可签到的 (插件, 账号)。
   *
   * 判定顺序**先插件后账号**：插件没签到钩子时，它下面的账号都不必查，
   * 免得对每个账号各做一次"代码加载了吗"的判断。
   *
   * 账号来源与账号列表端点**同一处**（`listAccounts` 按 `providerType` 过滤），
   * 避免两处口径漂移 —— 那种漂移的症状是"页面上有这个号，但自动签到不签它"。
   */
  async function candidates(): Promise<{ todo: Candidate[]; skipped: CheckinSkip[] }> {
    const todo: Candidate[] = [];
    const skipped: CheckinSkip[] = [];

    const allAccounts = await listAccounts(db);
    for (const entry of opts.runtimeRegistry?.all() ?? []) {
      const pluginId = entry.id;
      if (!entry.plugin) {
        skipped.push({ pluginId, reason: 'code_not_loaded' });
        continue;
      }
      /**
       * 是否支持签到要**按 provider 看**（D-31）。
       * 插件包里每个 provider 是独立工厂，能力可以完全不同：
       * `astudio` 的 `astudio` 与 `autoclaw` / `autoclaw-cn` 都各自实现，
       * 只查 `entry.plugin.instance.auth` 会漏掉只在某个 provider 上导出 checkin 的包。
       * 所以下面按 provider 逐个取实例判断，而不是整包一刀切。
       */
      const providerType = pluginProviderType(pluginId);
      const rows = allAccounts.filter((a) => a.providerType === providerType);
      if (rows.length === 0) {
        skipped.push({ pluginId, reason: 'no_accounts' });
        continue;
      }

      /** 凭据是 `(provider, slot)` 维度的，一次取齐建集合，不逐账号查库 */
      const creds = await listPluginCredentials(db, pluginId);
      const withCred = new Set(
        creds.filter((c) => c.hasAccess).map((c) => `${c.provider}\u0000${c.slot}`),
      );

      let pushed = 0;
      /** 该插件的账号里，有几个 provider 真的实现了签到 */
      let providersWithHook = 0;
      /** 有账号、但凭据不可用的个数 —— 与"不支持签到"要分开报 */
      let missingCredential = 0;

      for (const row of rows) {
        const provider = row.pluginProvider ?? '';
        const slot = row.pluginSlot ?? '';
        if (!provider) continue;

        /** 按 provider 取实例；取不到就退回整包实例（老插件只有一个工厂） */
        const instance = entry.plugin.perProvider.get(provider) ?? entry.plugin.instance;
        const hasHook = typeof instance?.auth?.checkin === 'function';
        if (hasHook) providersWithHook += 1;

        /**
         * ── 先判钩子、再判凭据，顺序不能反 ──
         * 反过来的话，一个"没有签到能力的插件"如果恰好也没凭据，
         * 会被记成 `no_credentials`，而它真正的原因是 `no_checkin_hook`。
         * 两者下一步动作不同：前者无需理会，后者要去登录。
         */
        if (!hasHook) continue;
        if (!withCred.has(`${provider}\u0000${slot}`)) {
          missingCredential += 1;
          continue;
        }

        todo.push({
          pluginId,
          accountPk: row.accountPk,
          accountName: row.name,
          provider,
          slot,
          plugin: entry.plugin,
        });
        pushed += 1;
      }

      /**
       * 一个都没进名单时必须说明为什么，分两种情况：
       *   · 没有任何 provider 实现签到 → `no_checkin_hook`（catpaw 就是这种）
       *   · 有实现签到、但账号都没凭据 → `no_credentials`
       *
       * 静默跳过是最坏的选择：使用者会以为"这个号在自动签到"，
       * 而它其实从未被尝试过。
       */
      if (pushed === 0) {
        skipped.push({
          pluginId,
          reason: providersWithHook === 0 ? 'no_checkin_hook' : 'no_credentials',
        });
      } else if (missingCredential > 0) {
        /** 部分账号缺凭据：名单里有别的号，但也要如实说"有几个被跳过了" */
        skipped.push({ pluginId, reason: 'no_credentials' });
      }
    }
    return { todo, skipped };
  }

  /**
   * 全部账号签到一次。
   *
   * POST 而不是 GET：它**改上游状态**。GET 会被浏览器预取、链接预览、
   * 甚至"打开页面"意外触发 —— 与单账号端点同一条理由。
   *
   * 对上游幂等（当天签过再签只返回 `done`），所以调度器重复触发不会多领；
   * 但**结果不同**（`claimed` vs `already`），这一点在返回里保留。
   */
  app.post(`${P}/plugins/checkin-all`, (req, reply) =>
    opts.guard(req, reply, async () => {
      const started = Date.now();
      const { todo, skipped } = await candidates();

      const results: CheckinAccountResult[] = [];
      /**
       * **串行**执行，不并发。请求打向不同上游，并发不会触发单个站点限流，
       * 但签到的副作用是改账号级积分状态 —— 一旦某个上游把并发签到判成
       * 异常行为，损失的是一个号一天的机会。串行多花几秒，在一天一次的
       * 任务里毫无意义。
       */
      for (const c of todo) {
        const t0 = Date.now();
        try {
          const r = await pluginSlotContext.run(c.slot, () => runAction(
            {
              plugin: c.plugin,
              pluginId: c.pluginId,
              provider: c.provider,
              store: credentialStoreOf(db, c.slot),
            },
            'checkin',
          ));
          const outcome = typeof r.data?.outcome === 'string' ? r.data.outcome : null;
          const message = r.message
            ?? (typeof r.data?.message === 'string' ? r.data.message : null);
          const credit = typeof r.data?.credit === 'number' ? r.data.credit : undefined;
          results.push({
            pluginId: c.pluginId,
            accountPk: c.accountPk,
            accountName: c.accountName,
            provider: c.provider,
            ok: r.ok,
            outcome,
            class: classifyOutcome(outcome, r.ok),
            message,
            ...(credit !== undefined ? { credit } : {}),
            latencyMs: Date.now() - t0,
          });
        } catch (err) {
          /** 单账号异常就地收起、继续下一个：不能让一个过期 token 拖垮整轮 */
          results.push({
            pluginId: c.pluginId,
            accountPk: c.accountPk,
            accountName: c.accountName,
            provider: c.provider,
            ok: false,
            outcome: null,
            class: 'failed',
            message: (err as Error).message,
            latencyMs: Date.now() - t0,
          });
        }
      }

      const counts: Record<CheckinClass, number> = {
        claimed: 0, already: 0, ineligible: 0, inactive: 0, failed: 0,
      };
      for (const r of results) counts[r.class] += 1;

      /**
       * 每个账号的结论写一条只增留痕 + 一行日志。
       *
       * 快照表只保留当天且会被下一轮覆盖，留痕表则是历史事实：
       * 「上个月 9 号那个号到底签上没有」只能从这里查。分类进 action
       * （`plugin.checkin.auto:claimed`），所以历史里也分得清新签与已签。
       * 详细 message 只进 console、不进留痕 —— 上游错误正文可能含链接或凭据。
       */
      for (const r of results) {
        await recordCheckinTrace(db, {
          pluginId: r.pluginId,
          accountName: r.accountName,
          checkinClass: r.class,
          ok: r.ok,
          ...(r.credit !== undefined ? { credit: r.credit } : {}),
        }, 'auto');
        req.log.info({
          pluginId: r.pluginId,
          accountName: r.accountName,
          outcome: r.outcome,
          class: r.class,
          credit: r.credit,
          message: r.message,
          latencyMs: r.latencyMs,
        }, '[plugins] auto checkin finished');
      }

      /**
       * 落库当天快照给总览只读展示。
       * 失败只记日志：签到已经发生，返回 5xx 会让调度器重试整轮 ——
       * 已签上的号再签一次虽然幂等，但 outcome 会从 claimed 变成 already，
       * 反而把"今天到底新签了几个"这组数据毁掉。
       */
      try {
        await recordPluginCheckinResults(db, results.map((r) => ({
          pluginId: r.pluginId,
          accountPk: r.accountPk,
          ok: r.ok,
          outcome: r.outcome,
          checkinClass: r.class,
          ...(r.credit !== undefined ? { credit: r.credit } : {}),
          message: r.message,
        })));
      } catch (err) {
        req.log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          '[plugins] failed to persist checkin-all results',
        );
      }

      /**
       * 有失败也返回 200，不用 5xx。
       *
       * 这是**批量**操作，部分失败是正常业务结果（某个号 token 过期）。
       * 返回 5xx 会让调度器记成"任务失败"，若它配了 retries 就会对
       * **所有**账号再来一遍 —— 已经签上的号被再签一次。
       * 需要告警的人读 `allOk` 就够了。
       */
      const body: CheckinAllResult = {
        attempted: results.length,
        counts,
        results,
        skipped,
        allOk: counts.failed === 0,
        durationMs: Date.now() - started,
      };
      return body;
    }),
  );

  /** 只读：谁会被签到。用于核对配置，不产生任何副作用 */
  app.get(`${P}/plugins/checkin-all/preview`, (req, reply) =>
    opts.guard(req, reply, async () => {
      const { todo, skipped } = await candidates();
      return {
        willCheckin: todo.map((c) => ({
          pluginId: c.pluginId,
          accountPk: c.accountPk,
          accountName: c.accountName,
          provider: c.provider,
        })),
        skipped,
        message: '只列名单、不执行签到；要执行请 POST 同一路径（去掉 /preview）',
      };
    }),
  );

  /**
   * 只读：今天各账号**已经发生**的签到结论。
   *
   * 与 /preview 的区别：preview 回答"谁可以签"（能力），这里回答"谁签过了"
   * （事实）。两者都不调用插件钩子 —— 总览页打开时不会因此打上游。
   */
  app.get(`${P}/plugins/checkin-status`, (req, reply) =>
    opts.guard(req, reply, async () => {
      const rows = await listPluginCheckinResults(db);
      return {
        day: checkinDayOf(),
        results: rows.map((r) => ({
          pluginId: r.pluginId,
          accountPk: r.accountPk,
          ok: r.ok,
          outcome: r.outcome,
          checkinClass: r.checkinClass,
          credit: r.credit,
          message: r.message,
          checkedAt: r.checkedAt.toISOString(),
        })),
        message: '只读当天已落库的签到结论，不调用任何插件签到钩子',
      };
    }),
  );
}
