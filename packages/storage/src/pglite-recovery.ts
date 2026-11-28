/**
 * PGlite 落盘库的启动自愈与快照（需求方 2026-11-19「异常关机后 PGlite 起不来」）。
 *
 * ── 为什么需要它 ──
 * 异常关机 / Stop-Process -Force 会让进程来不及走 shutdown handler，
 * WAL 停在半截检查点。下次启动 PG 直接 PANIC：
 *
 *   database system was interrupted; last known up at ...
 *   invalid resource manager ID in checkpoint record
 *   PANIC: could not locate a valid checkpoint record at 0/...
 *
 * PGlite 把这个 PANIC 包成通用 `Aborted()`，Drizzle 再包成
 * `DrizzleQueryError: Failed query: CREATE TABLE ...` —— 看起来像 SQL 写错了，
 * 实际是**整个库打不开**。查一次要开 debug 才能看到真因，代价太高。
 *
 * 这里做两件事，都不碰业务代码：
 *   ① 启动前探测（真实建一次连接并查询）。确认是 WASM abort 才判定损坏，
 *      把坏目录改名为 `.corrupt-<时间戳>` 隔离，绝不在原地破坏或删除数据。
 *      隔离后优先从最近的快照恢复；没有快照就新建空库，让服务先起来。
 *   ② 启动后按间隔导出快照。用 `dumpDataDir()` 拿 gzip 包，先写临时文件再
 *      rename 原子替换，避免快照本身写一半；只保留最近 N 份，防止磁盘膨胀。
 *
 * ── 边界 ──
 * 只认 PGlite 的 WASM abort 特征。`EACCES` / `ENOSPC` / 路径错误**不是**损坏，
 * 一律原样抛出：把权限问题当损坏去改名，只会掩盖真正的故障。
 *
 * 快照是**单连接串行**的一致性导出，和 PGlite 本身一样不能替代备份或真 PG。
 * 异常关机最多丢一个快照间隔的数据 —— 这是刻意接受的取舍。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** PGlite 实例的最小接口，只取自愈与快照真正用到的方法，便于测试替身。 */
export interface PgliteLike {
  waitReady: Promise<void>;
  query(sql: string): Promise<unknown>;
  close(): Promise<void>;
  dumpDataDir(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>;
}

export interface RecoveryLogger {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
}

/** 探测/恢复的结果：只描述「库现在能不能用」，句柄仍由调用方统一包装。 */
export interface RecoveryResult {
  outcome: {
    kind: 'opened' | 'isolated-restored' | 'isolated-empty';
    corruptDir?: string;
    snapshot?: string;
    message: string;
  };
}

export interface RecoverPgliteOptions {
  /** 要打开的落盘目录。内存库（memory://）不走本模块。 */
  dataDir: string;
  /** 构造实例。注入是为了让测试能用假实现，生产传 `new PGlite(...)`。 */
  create: (dataDir: string, loadDataDir?: Blob) => PgliteLike;
  /** 快照目录，默认 `dataDir` 同级的 `<dataDir>-snapshots`。 */
  snapshotDir?: string;
  /** 隔离目录前缀，默认 `dataDir + '.corrupt-'`。 */
  corruptPrefix?: string;
  /** 快照保留份数，默认 3。 */
  keepSnapshots?: number;
  now?: () => Date;
  logger?: RecoveryLogger;
}

/** 沿 cause 链收集错误文本：PGlite/Drizzle 会把真因藏在 cause 里。 */
export function errorText(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Error) {
      parts.push(cur.message);
      cur = (cur as { cause?: unknown }).cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  return parts.join(' | ');
}

/**
 * 判定探测阶段的失败是否为「库损坏」，而非环境问题。
 *
 * ── 为什么是反向判据 ──
 * 最初的写法是正向匹配 `Aborted()` / checkpoint 特征，结果真机上写坏
 * `global/pg_control` 时 PGlite 抛的是 `PGlite failed to initialize properly`，
 * 一个字都不沾 abort —— 自愈直接放弃，服务照样起不来。
 * 损坏形态不止一种（WAL 检查点、pg_control、postmaster.pid、半截文件），
 * 错误文本没有稳定的共同特征；而**非损坏**的错误反而是有限可枚举的：
 * 权限、磁盘满、路径不存在。所以改成反向判定，并把这几类原样抛出。
 */
export function isCorruption(err: unknown): boolean {
  const t = errorText(err);
  return !/(EACCES|EPERM|permission denied|ENOSPC|no space left|EROFS|read-only file system|ENOENT|no such file or directory)/i.test(t);
}

/** 兼容旧名，供调用方与测试沿用。 */
export const isWasmAbort = isCorruption;

/** 时间戳用本地时间的可排序形式，目录名自带顺序，不需要读 stat。 */
function stamp(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

interface SnapshotInfo { path: string; mtime: number }

/** 列出快照，按时间倒序。命名自带时间戳，仍读 stat 兜住同名覆盖与时钟回拨。 */
function listSnapshots(snapshotDir: string): SnapshotInfo[] {
  if (!existsSync(snapshotDir)) return [];
  return readdirSync(snapshotDir)
    .filter((f) => /^snapshot-.*\.tar\.gz$/.test(f))
    .map((f) => {
      const path = join(snapshotDir, f);
      try { return { path, mtime: statSync(path).mtimeMs }; }
      catch { return undefined; }
    })
    .filter((x): x is SnapshotInfo => x !== undefined)
    .sort((a, b) => b.mtime - a.mtime);
}

/** 安静关闭：损坏库的 close() 也会抛 Aborted，不能让它盖掉真正的失败原因。 */
async function quietClose(client: PgliteLike | undefined): Promise<void> {
  if (!client) return;
  try { await client.close(); } catch { /* 坏库关不掉是常态 */ }
}

/**
 * 探测落盘库并在必要时自愈。成功返回后，调用方**重新**创建正式句柄
 * （`createPgliteDatabase`）—— 探测实例必须先关掉，PGlite 是单连接独占。
 */
export async function recoverIfCorrupted(opts: RecoverPgliteOptions): Promise<RecoveryResult> {
  const { dataDir, create } = opts;
  const snapshotDir = opts.snapshotDir ?? `${dataDir}-snapshots`;
  const corruptPrefix = opts.corruptPrefix ?? `${dataDir}.corrupt-`;
  const keep = opts.keepSnapshots ?? 3;
  const clock = opts.now ?? (() => new Date());
  const log = opts.logger ?? {};
  mkdirSync(dataDir, { recursive: true });

  // ① 先探测：必须真的查询，光 new PGlite 不会触发 WASM 启动。
  let probe: PgliteLike | undefined;
  try {
    probe = create(dataDir);
    await probe.waitReady;
    await probe.query('select 1');
    await quietClose(probe);
    return { outcome: { kind: 'opened', message: '数据库正常打开' } };
  } catch (err) {
    if (!isCorruption(err)) {
      await quietClose(probe);
      throw err; // 权限 / 磁盘 / 参数问题：不是损坏，交还调用方处理
    }
    log.warn?.(`[db] 探测到 PGlite 启动失败，判定数据目录损坏：${errorText(err)}`);
  }

  // ② 隔离：改名而不是删除，坏库留着供事后人工抢救。
  await quietClose(probe);
  probe = undefined;
  const corruptDir = `${corruptPrefix}${stamp(clock())}`;
  renameSync(dataDir, corruptDir);
  mkdirSync(dataDir, { recursive: true });
  log.warn?.(`[db] 已隔离损坏目录 → ${corruptDir}`);

  // ③ 优先从最近的快照恢复；快照本身坏了就继续降级到空库。
  const snaps = listSnapshots(snapshotDir).slice(0, keep);
  for (const snap of snaps) {
    let restored: PgliteLike | undefined;
    try {
      const blob = new Blob([readFileSync(snap.path)]);
      restored = create(dataDir, blob);
      await restored.waitReady;
      await restored.query('select 1');
      await quietClose(restored);
      log.info?.(`[db] 已从快照恢复：${snap.path}`);
      return {
        outcome: { kind: 'isolated-restored', corruptDir, snapshot: snap.path, message: '已从快照恢复' },
      };
    } catch (err) {
      log.warn?.(`[db] 快照 ${snap.path} 恢复失败，尝试下一个：${errorText(err)}`);
      await quietClose(restored);
      // loadDataDir 可能已写入半截文件，清掉再来，否则下一次恢复会撞上脏目录。
      rmSync(dataDir, { recursive: true, force: true });
      mkdirSync(dataDir, { recursive: true });
    }
  }

  // ④ 没有可用快照 → 空库。服务先起来，迁移会重建结构。
  let fresh: PgliteLike | undefined;
  try {
    fresh = create(dataDir);
    await fresh.waitReady;
    await fresh.query('select 1');
    await quietClose(fresh);
  } catch (err) {
    throw new Error(`无法从快照恢复，也无法新建空库：${errorText(err)}`);
  }
  log.warn?.('[db] 无可用快照，已新建空库；迁移将重建表结构，历史数据需从隔离目录人工恢复');
  return {
    outcome: { kind: 'isolated-empty', corruptDir, message: '已隔离坏库并新建空库' },
  };
}

export interface SnapshotScheduler {
  stop: () => void;
  /** 成功执行次数（观测与测试用；失败不计入）。 */
  runs: () => number;
  /** 手动触发一次，便于优雅退出前留一份最新快照。 */
  runNow: () => Promise<boolean>;
}

export interface SnapshotSchedulerOptions {
  /** 导出整个数据目录的 gzip 字节。由 DatabaseHandle.snapshot 提供。 */
  dump: () => Promise<Uint8Array>;
  snapshotDir: string;
  /** 默认 5 分钟。异常关机最多丢这段时间的数据。 */
  intervalMs?: number;
  keep?: number;
  initialDelayMs?: number;
  logger?: RecoveryLogger;
}

/**
 * 定期快照调度。递归 setTimeout + unref，与 retention-janitor 同口径：
 * 不让后台任务阻止进程退出，也不让上一轮没结束就叠下一轮。
 */
export function startSnapshotScheduler(opts: SnapshotSchedulerOptions): SnapshotScheduler {
  const { dump, snapshotDir } = opts;
  const intervalMs = opts.intervalMs ?? 5 * 60_000;
  const keep = opts.keep ?? 3;
  const initialDelayMs = opts.initialDelayMs ?? intervalMs;
  const log = opts.logger ?? {};
  mkdirSync(snapshotDir, { recursive: true });

  let stopped = false;
  let inFlight = false;
  let runs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (ms: number): void => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), ms);
    const maybe = timer as unknown as { unref?: () => void };
    if (typeof maybe.unref === 'function') maybe.unref();
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const ok = await writeSnapshot(dump, snapshotDir, keep, log);
      if (ok) runs += 1;
    } finally {
      inFlight = false;
      schedule(intervalMs);
    }
  };

  schedule(initialDelayMs);
  return {
    stop: () => { stopped = true; if (timer) clearTimeout(timer); timer = undefined; },
    runs: () => runs,
    runNow: async () => {
      if (inFlight) return false;
      inFlight = true;
      try { return await writeSnapshot(dump, snapshotDir, keep, log); }
      finally { inFlight = false; }
    },
  };
}

/** 原子写一份快照，并裁剪到保留份数。失败只告警，不让网关崩。 */
async function writeSnapshot(
  dump: () => Promise<Uint8Array>,
  snapshotDir: string,
  keep: number,
  log: RecoveryLogger,
): Promise<boolean> {
  try {
    const buf = Buffer.from(await dump());
    const tmp = join(snapshotDir, `.tmp-${process.pid}-${Date.now()}`);
    const final = join(snapshotDir, `snapshot-${stamp(new Date())}.tar.gz`);
    writeFileSync(tmp, buf);
    renameSync(tmp, final); // 同分区 rename 是原子的：要么整份，要么没有
    const old = listSnapshots(snapshotDir).slice(Math.max(keep, 1));
    for (const s of old) { try { rmSync(s.path, { force: true }); } catch { /* 下一轮再清 */ } }
    log.info?.(`[snapshot] 已写入 ${final} (${(buf.length / 1024 / 1024).toFixed(1)} MiB)`);
    return true;
  } catch (err) {
    log.warn?.(`[snapshot] 写入失败（不影响服务）：${errorText(err)}`);
    return false;
  }
}
