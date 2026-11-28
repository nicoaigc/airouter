/**
 * PGlite 落盘库的自愈与快照（需求方 2026-11-19 异常关机复盘）。
 *
 * ── 这里锁的是什么 ──
 * 真库被 WASM abort 后 `close()` 也会抛，且 PGlite 单连接独占，
 * 测试里用真实例构造"损坏目录"既慢又不稳定。这里用假 client 驱动
 * 状态机，钉死四条不能退化的行为：
 *   1. 能打开就不动它（不误隔离健康库）
 *   2. 只有 WASM abort 才隔离；权限/磁盘错误原样抛出，绝不改名掩盖故障
 *   3. 隔离后优先用快照恢复；快照坏了继续降级到空库，服务必须能起来
 *   4. 快照原子落盘 + 只留最近 N 份，写失败只告警不抛
 */
import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  recoverIfCorrupted,
  startSnapshotScheduler,
  isWasmAbort,
  errorText,
  type PgliteLike,
} from '@airouter/storage';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'airouter-recovery-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const abort = () => Object.assign(new Error('Aborted(). Build with -sASSERTIONS for more info.'), {
  cause: new Error('could not locate a valid checkpoint record at 0/2564BB8'),
});

/**
 * 假 client。损坏是**目录**的属性而不是实例的属性：一旦隔离换了目录，
 * 新实例就必须能打开。用回调计数模拟"第一次 create 拿到坏目录"。
 */
function fakeClient(opts: { failFirstCreate?: boolean } = {}): () => PgliteLike {
  let created = 0;
  return () => {
    created += 1;
    const isBad = opts.failFirstCreate && created === 1;
    return {
      waitReady: Promise.resolve(),
      async query() {
        if (isBad) throw abort();
        return { rows: [] };
      },
      async close() {},
      async dumpDataDir() {
        return { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
      },
    };
  };
}

describe('错误分类', () => {
  it('认损坏特征：WASM abort / checkpoint / pg_control 初始化失败', () => {
    expect(isWasmAbort(abort())).toBe(true);
    expect(isWasmAbort(new Error('invalid resource manager ID in checkpoint record'))).toBe(true);
    // 真机上写坏 pg_control 时 PGlite 抛的是这句，不含 Aborted，必须认出来
    expect(isWasmAbort(new Error('PGlite failed to initialize properly'))).toBe(true);
  });

  it('环境问题不判损坏：权限 / 磁盘 / 路径', () => {
    expect(isWasmAbort(new Error('EACCES: permission denied'))).toBe(false);
    expect(isWasmAbort(new Error('ENOSPC: no space left'))).toBe(false);
    expect(isWasmAbort(new Error('ENOENT: no such file or directory'))).toBe(false);
  });

  it('errorText 串起 cause 链，便于日志看到真因', () => {
    expect(errorText(new Error('outer', { cause: new Error('inner') }))).toContain('inner');
  });
});

describe('启动自愈', () => {
  it('健康库直接打开，不隔离、不恢复', async () => {
    const base = tempDir();
    const dataDir = join(base, 'pglite');
    mkdirSync(dataDir);
    const result = await recoverIfCorrupted({ dataDir, create: fakeClient() });
    expect(result.outcome.kind).toBe('opened');
    expect(existsSync(join(base, 'pglite.corrupt-' + new Date().getFullYear()))).toBe(false);
  });

  it('WASM abort → 隔离坏目录 → 新建空库', async () => {
    const base = tempDir();
    const dataDir = join(base, 'pglite');
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, 'PG_VERSION'), '17');
    const result = await recoverIfCorrupted({
      dataDir,
      create: fakeClient({ failFirstCreate: true }),
      logger: { warn: () => {} },
    });
    expect(result.outcome.kind).toBe('isolated-empty');
    expect(result.outcome.corruptDir).toContain('pglite.corrupt-');
    // 坏目录被改名保留（供人工抢救），新目录是干净的
    expect(readdirSync(base).filter((f) => f.startsWith('pglite.corrupt-'))).toHaveLength(1);
    expect(existsSync(join(dataDir, 'PG_VERSION'))).toBe(false);
  });

  it('有快照时优先恢复，快照内容被作为 loadDataDir 传入', async () => {
    const base = tempDir();
    const dataDir = join(base, 'pglite');
    const snapshotDir = join(base, 'snaps');
    mkdirSync(dataDir);
    mkdirSync(snapshotDir);
    writeFileSync(join(snapshotDir, 'snapshot-20261119-130000.tar.gz'), 'fake-gzip');
    let sawBlob = false;
    const create = fakeClient({ failFirstCreate: true });
    const result = await recoverIfCorrupted({
      dataDir,
      snapshotDir,
      create: (_dir, load) => {
        if (load) sawBlob = true;
        return create();
      },
      logger: { warn: () => {}, info: () => {} },
    });
    expect(result.outcome.kind).toBe('isolated-restored');
    expect(result.outcome.snapshot).toContain('snapshot-');
    expect(sawBlob).toBe(true);
  });

  it('快照损坏时降级到空库，不让服务卡住', async () => {
    const base = tempDir();
    const dataDir = join(base, 'pglite');
    const snapshotDir = join(base, 'snaps');
    mkdirSync(dataDir);
    mkdirSync(snapshotDir);
    writeFileSync(join(snapshotDir, 'snapshot-bad.tar.gz'), 'garbage');
    let calls = 0;
    const result = await recoverIfCorrupted({
      dataDir,
      snapshotDir,
      create: () => {
        calls += 1;
        // 第 1 次探测失败；第 2 次恢复加载快照也失败；第 3 次建空库成功
        return fakeClient({ failFirstCreate: calls < 3 })();
      },
      logger: { warn: () => {}, info: () => {} },
    });
    expect(result.outcome.kind).toBe('isolated-empty');
  });

  it('非 WASM 错误原样抛出，绝不改名隔离', async () => {
    const base = tempDir();
    const dataDir = join(base, 'pglite');
    mkdirSync(dataDir);
    await expect(recoverIfCorrupted({
      dataDir,
      create: () => ({
        ...fakeClient()(),
        query: async () => { throw new Error('EACCES: permission denied'); },
      }),
    })).rejects.toThrow('EACCES');
    expect(readdirSync(base)).toEqual(['pglite']);
  });
});

describe('快照调度', () => {
  it('原子写入并只保留最近 N 份', async () => {
    const base = tempDir();
    const snapshotDir = join(base, 'snaps');
    mkdirSync(snapshotDir);
    let n = 0;
    const scheduler = startSnapshotScheduler({
      dump: async () => new Uint8Array([++n]),
      snapshotDir,
      intervalMs: 60_000,
      keep: 2,
      initialDelayMs: 0,
    });
    // initialDelay 0 会排一次，但这里直接手动跑三次，避免测试依赖定时器
    await scheduler.runNow();
    await new Promise((r) => setTimeout(r, 1100)); // 时间戳按秒，确保文件名不同
    await scheduler.runNow();
    await new Promise((r) => setTimeout(r, 1100));
    await scheduler.runNow();
    scheduler.stop();
    const files = readdirSync(snapshotDir).filter((f) => f.endsWith('.tar.gz'));
    expect(files).toHaveLength(2);
    expect(readFileSync(join(snapshotDir, files[0]!)).length).toBeGreaterThan(0);
    expect(readdirSync(snapshotDir).some((f) => f.startsWith('.tmp-'))).toBe(false);
  });

  it('dump 失败只告警，不抛出也不计入成功次数', async () => {
    const base = tempDir();
    const snapshotDir = join(base, 'snaps');
    const warns: string[] = [];
    const scheduler = startSnapshotScheduler({
      dump: async () => { throw new Error('dump exploded'); },
      snapshotDir,
      initialDelayMs: 60_000,
      logger: { warn: (m) => warns.push(m) },
    });
    await expect(scheduler.runNow()).resolves.toBe(false);
    expect(scheduler.runs()).toBe(0);
    expect(warns.join(' ')).toContain('dump exploded');
    scheduler.stop();
  });
});
