import { describe, it, expect } from 'vitest';
import { isForbiddenOutboundHost } from '@airouter/plugins';

/**
 * RV-11 回归：2026-11-05 评审实测发现旧的「字符串切分 + 正则前缀」实现有 9 个绕过用例。
 * 本用例集锁定修复，任一回归即 CI 失败。
 */
const MUST_BLOCK: Array<[string, string]> = [
  ['点分环回', 'http://127.0.0.1'],
  ['省略段环回', 'http://127.1'],
  ['三段环回', 'http://127.0.1'],
  ['十六进制分段', 'http://0x7f.0.0.1'],
  ['十进制整数', 'http://2130706433'],
  ['十六进制整数', 'http://0x7f000001'],
  ['IPv6 环回', 'http://[::1]'],
  ['IPv6 环回带端口', 'http://[::1]:8080'],
  ['IPv6 全展开环回', 'http://[0:0:0:0:0:0:0:1]'],
  ['userinfo 伪装', 'http://user:pw@127.0.0.1'],
  ['十进制零', 'http://0'],
  ['全零', 'http://0.0.0.0'],
  ['私网 A', 'http://10.0.0.5'],
  ['私网 B', 'http://172.16.0.1'],
  ['私网 B 上界', 'http://172.31.255.255'],
  ['私网 C', 'http://192.168.1.1'],
  ['云元数据', 'http://169.254.169.254'],
  ['CGNAT', 'http://100.64.0.1'],
  ['组播', 'http://224.0.0.1'],
  ['localhost', 'http://localhost'],
  ['localhost 子域', 'http://foo.localhost'],
  ['内网域名', 'http://db.internal'],
  ['mDNS 域名', 'http://printer.local'],
  ['元数据域名', 'http://metadata.google.internal'],
  ['IPv4 映射 IPv6', 'http://[::ffff:127.0.0.1]'],
  ['裸主机名', '127.0.0.1:8080'],
  ['空串', ''],
];

const MUST_ALLOW: Array<[string, string]> = [
  ['常规 API', 'https://api.example.com'],
  ['带路径', 'https://api.openai.com/v1'],
  ['非私网 172.32', 'http://172.32.0.1'],
  ['非私网 100.128', 'http://100.128.0.1'],
  ['公网 IPv6', 'http://[2001:db8::1]'],
];

describe('RV-11 / NFR-13 出站主机校验（规范化后判等）', () => {
  for (const [label, host] of MUST_BLOCK) {
    it(`拒绝 ${label}：${host || '(空串)'}`, () => {
      expect(isForbiddenOutboundHost(host)).toBe(true);
    });
  }
  for (const [label, host] of MUST_ALLOW) {
    it(`放行 ${label}：${host}`, () => {
      expect(isForbiddenOutboundHost(host)).toBe(false);
    });
  }

  it('覆盖旧实现全部 9 个绕过用例（防回归基线）', () => {
    const bypasses = [
      'http://0x7f.0.0.1', 'http://2130706433', 'http://0x7f000001',
      'http://[::1]', 'http://[::1]:8080', 'http://[0:0:0:0:0:0:0:1]',
      'http://user:pw@127.0.0.1', 'http://0', 'http://foo.localhost',
    ];
    expect(bypasses.filter((h) => !isForbiddenOutboundHost(h))).toEqual([]);
  });
});
