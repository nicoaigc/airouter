/**
 * 密钥脱敏测试（FR-03 保留部分）。
 *
 * D-17 决定不做静态加密，但**脱敏一条不放松**。
 * 这个文件的每一条断言都对应一个真实泄漏场景：
 * 列表接口返回明文、导出文件带 Key、日志里 grep 到 Key、
 * 错误体把 Authorization 头吐给客户端。
 */
import { describe, it, expect } from 'vitest';
import {
  maskSecret,
  fingerprintSecret,
  redactText,
  redactDeep,
  containsPlaintextSecret,
  REDACTED,
} from '@airouter/core';

describe('maskSecret：列表接口只给掩码', () => {
  it('保留前缀与末 4 位，中间遮挡', () => {
    expect(maskSecret('sk-ms-abcdefgh1234')).toBe('sk-ms-****1234');
  });

  it('两段前缀（sk-airouter-）保留到第二个连字符', () => {
    expect(maskSecret('sk-airouter-a8f2c9d1e4b79c41')).toBe('sk-airouter-****9c41');
  });

  it('单段前缀（st-xxx）保留到第一个连字符', () => {
    expect(maskSecret('st-3c71aaaabbbbcccc')).toBe('st-****cccc');
  });

  it('太短的串整体遮蔽（无法既留前缀又留末 4 位）', () => {
    expect(maskSecret('abc123')).toBe('****');
    expect(maskSecret('12345678')).toBe('****');
  });

  it('空串返回空串而不是 ****', () => {
    expect(maskSecret('')).toBe('');
    expect(maskSecret('   ')).toBe('');
  });

  it('掩码结果本身不再含可用的中段（防"掩码没遮全"）', () => {
    const raw = 'sk-ms-abcdefgh1234';
    const masked = maskSecret(raw);
    // 中间 8 位是密钥主体，绝不能出现在掩码里
    expect(masked).not.toContain('abcdefgh');
    expect(masked.length).toBeLessThan(raw.length);
  });
});

describe('fingerprintSecret：去重用，不是防碰撞', () => {
  it('同一密钥指纹稳定', () => {
    const a = fingerprintSecret('sk-ms-abcdefgh1234');
    const b = fingerprintSecret('sk-ms-abcdefgh1234');
    expect(a).toBe(b);
  });

  it('不同密钥指纹不同', () => {
    expect(fingerprintSecret('sk-ms-aaaa')).not.toBe(fingerprintSecret('sk-ms-bbbb'));
  });

  it('指纹不含原文任何片段', () => {
    const fp = fingerprintSecret('sk-ms-abcdefgh1234');
    expect(fp).not.toContain('sk');
    expect(fp).not.toContain('abcdefgh');
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
  });

  it('首尾空格不影响指纹（避免"看起来一样却判重复失败"）', () => {
    expect(fingerprintSecret('  sk-ms-x  ')).toBe(fingerprintSecret('sk-ms-x'));
  });
});

describe('redactText：日志与错误体兜底', () => {
  it('OpenAI 风格 Key 被替换', () => {
    const out = redactText('failed with key sk-abcdefghijklmnop');
    expect(out).toContain(REDACTED);
    expect(out).not.toContain('abcdefghijklmnop');
  });

  it('SenseTime / MoYi 前缀同样处理', () => {
    expect(redactText('st-abcdefghijklmnop')).toBe(REDACTED);
    expect(redactText('my-abcdefghijklmnop')).toBe(REDACTED);
  });

  it('整条 Authorization 头被替换（含 Bearer）', () => {
    const out = redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz');
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz');
  });

  it('x-api-key 头被替换（Anthropic 风格）', () => {
    const out = redactText('headers: {"x-api-key":"abcdefghijklmnopqrst"}');
    expect(out).not.toContain('abcdefghijklmnopqrst');
  });

  it('一行里多个密钥全部替换（不是只换第一个）', () => {
    const out = redactText('a=sk-aaaaaaaaaaaaaa b=sk-bbbbbbbbbbbbbb');
    expect(out).not.toContain('sk-aaaaaaaaaaaaaa');
    expect(out).not.toContain('sk-bbbbbbbbbbbbbb');
    expect(out.split(REDACTED).length - 1).toBe(2);
  });

  it('不含密钥的文本原样返回（不做无谓改写）', () => {
    const s = 'upstream returned 503 after 5000ms';
    expect(redactText(s)).toBe(s);
  });
});

describe('redactDeep：对象深脱敏', () => {
  it('嵌套对象与数组里的密钥都被替换', () => {
    const input = {
      provider: 'modelscope',
      keys: [
        { alias: 'main', value: 'sk-aaaaaaaaaaaaaaaa' },
        { alias: 'backup', value: 'sk-bbbbbbbbbbbbbbbb' },
      ],
      meta: { note: 'ok', leaked: 'Authorization: Bearer zzzzzzzzzzzzzzzzzz' },
    };
    const out = redactDeep(input);
    const json = JSON.stringify(out);
    expect(json).not.toContain('sk-aaaaaaaaaaaaaaaa');
    expect(json).not.toContain('sk-bbbbbbbbbbbbbbbb');
    expect(json).not.toContain('zzzzzzzzzzzzzzzzzz');
  });

  it('不修改入参（避免"脱敏了但原对象还在别处被用"）', () => {
    const input = { k: 'sk-aaaaaaaaaaaaaaaa' };
    redactDeep(input);
    expect(input.k).toBe('sk-aaaaaaaaaaaaaaaa');
  });

  it('键名里的密钥也脱敏', () => {
    const out = redactDeep({ 'sk-aaaaaaaaaaaaaaaa': 'x' } as Record<string, unknown>);
    expect(Object.keys(out)[0]).toBe(REDACTED);
  });

  it('非字符串原样保留（数字 / 布尔 / null 不被破坏）', () => {
    const out = redactDeep({ n: 42, b: false, z: null, arr: [1, 2] });
    expect(out).toEqual({ n: 42, b: false, z: null, arr: [1, 2] });
  });
});

describe('containsPlaintextSecret：CI 与测试的判据', () => {
  it('能识别明文残留', () => {
    expect(containsPlaintextSecret(JSON.stringify({ k: 'sk-abcdefghijklmnop' }))).toBe(true);
  });

  it('脱敏过的不再命中', () => {
    const raw = JSON.stringify({ k: 'sk-abcdefghijklmnop' });
    expect(containsPlaintextSecret(redactText(raw))).toBe(false);
  });

  it('掩码结果不命中（掩码是安全的，不该被误判）', () => {
    expect(containsPlaintextSecret(maskSecret('sk-ms-abcdefgh1234'))).toBe(false);
  });

  it('重复调用结果一致（正则 lastIndex 不会污染状态）', () => {
    const s = 'sk-abcdefghijklmnop';
    expect(containsPlaintextSecret(s)).toBe(true);
    expect(containsPlaintextSecret(s)).toBe(true);
    expect(containsPlaintextSecret('clean')).toBe(false);
    expect(containsPlaintextSecret(s)).toBe(true);
  });
});
