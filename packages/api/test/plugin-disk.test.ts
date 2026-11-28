import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { removePluginDir, writeStaged } from '../src/plugin-disk';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'airouter-plugin-disk-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 子模块的 `.git` 是文件而不是目录，内容形如 `gitdir: ...` */
async function vcsManagedPlugin(id: string): Promise<string> {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.git'), `gitdir: ../../.git/modules/${id}\n`, 'utf8');
  await writeFile(join(dir, 'index.mjs'), 'export const marker = 1\n', 'utf8');
  return dir;
}

describe('VCS 管理的插件目录（子模块）', () => {
  test('卸载不得删除子模块目录', async () => {
    const dir = await vcsManagedPlugin('modelscope');
    await expect(removePluginDir(root, 'modelscope')).rejects.toThrow(/VCS-managed/);
    expect(await readFile(join(dir, 'index.mjs'), 'utf8')).toContain('marker = 1');
    expect(await readFile(join(dir, '.git'), 'utf8')).toContain('gitdir:');
  });

  test('覆盖安装不得改写子模块目录', async () => {
    const dir = await vcsManagedPlugin('modelscope');
    await expect(
      writeStaged(root, 'modelscope', 'export const marker = 2\n', '{}'),
    ).rejects.toThrow(/VCS-managed/);
    expect(await readFile(join(dir, 'index.mjs'), 'utf8')).toContain('marker = 1');
  });

  test('普通目录仍可安装和卸载', async () => {
    const { dir } = await writeStaged(root, 'plain', 'export const x = 1\n', '{}');
    expect(await readFile(join(dir, 'index.mjs'), 'utf8')).toContain('x = 1');
    expect(await removePluginDir(root, 'plain')).toBe(true);
    expect(await removePluginDir(root, 'plain')).toBe(false);
  });
});
