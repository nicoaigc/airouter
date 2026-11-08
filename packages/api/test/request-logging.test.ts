/**
 * 服务日志体积回归（2026-11-07 二次复核）。
 *
 * 实测 Fastify 默认每请求输出 2 行 / 377 B；30 min 压测基线 241.2 RPS
 * 折合 312 MB/小时。请求日志（DB 表）与服务日志（stdout）是两条**独立**的
 * 膨胀路径：只要部署层把 stdout 重定向到文件（systemd / docker 日志驱动 /
 * `> app.log`），约 1.6 小时就能写出 500 MB，与行数上限无关。
 *
 * 本文件锁定后者；前者由 storage/test/retention-cap.test.ts 覆盖。
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '@airouter/api';

function capture(): { lines: string[]; stream: { write: (msg: string) => void }; text: () => string } {
  const lines: string[] = [];
  return {
    lines,
    stream: { write: (msg: string) => { lines.push(msg); } },
    text: () => lines.join(''),
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('每请求服务日志默认关闭', () => {
  it('20 个请求不产生请求级日志，但应用主动写的 info 仍输出', async () => {
    const c = capture();
    app = await buildApp({ logger: true, loggerStream: c.stream });
    app.log.info('startup marker');

    for (let i = 0; i < 20; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
    }

    expect(c.text()).toContain('startup marker');
    expect(c.text()).not.toContain('incoming request');
    expect(c.text()).not.toContain('request completed');
    // 若请求级日志被误打开，20 个请求会写 40 行；这里必须只有应用那一行左右
    expect(c.lines.length).toBeLessThanOrEqual(2);
  });

  it('显式 logRequests:true 可恢复每请求日志，保留排障开关', async () => {
    const c = capture();
    app = await buildApp({ logger: true, logRequests: true, loggerStream: c.stream });

    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
    }

    expect(c.text()).toContain('incoming request');
    expect(c.text()).toContain('request completed');
  });
});
