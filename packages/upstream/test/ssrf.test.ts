/**
 * SSRF 静态校验（NFR-13 第一重 / NFR-18）。
 *
 * 纯函数测试，不碰网络。这里的每个用例都对应一种真实的绕过手法，
 * 不是为了凑覆盖率 —— 少测一种，就等于给那条路留了口子。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { checkUpstreamUrl, buildUpstreamUrl } from '@airouter/upstream';

const ENV_KEY = 'AIROUTER_ALLOW_LOOPBACK_UPSTREAM';
const original = process.env[ENV_KEY];

afterEach(() => {
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
});

describe('A. 协议与凭据', () => {
  it('https 正常通过', () => {
    const r = checkUpstreamUrl('https://api.openai.com/v1');
    expect(r.ok).toBe(true);
    expect(r.normalized).toBe('https://api.openai.com');
  });

  it('http 也允许（本机开发与部分私有部署）', () => {
    expect(checkUpstreamUrl('http://api.example.com/v1').ok).toBe(true);
  });

  it.each(['file:///etc/passwd', 'ftp://x.com', 'gopher://x.com', 'data:text/plain,x'])(
    '拒绝非 http(s) 协议：%s',
    (url) => {
      const r = checkUpstreamUrl(url);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('unsupported_protocol');
    }
  );

  it('拒绝 URL 内嵌凭据（密钥泄漏的经典路径）', () => {
    const r = checkUpstreamUrl('https://user:pass@api.example.com/v1');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('credentials_in_url');
  });

  it('非法 URL → invalid_url', () => {
    expect(checkUpstreamUrl('not-a-url').reason).toBe('invalid_url');
  });
});

describe('B. 内网与保留地址（逐段覆盖）', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.0.0.53', 'loopback 段内任意地址'],
    ['10.0.0.1', '私有 A 段'],
    ['172.16.0.1', '私有 B 段低端'],
    ['172.31.255.255', '私有 B 段高端'],
    ['192.168.1.1', '私有 C 段'],
    ['169.254.169.254', '云元数据服务'],
    ['0.0.0.0', '零地址（部分系统等价 localhost）'],
    ['100.64.0.1', 'CGNAT 段'],
  ])('拒绝 %s（%s）', (host) => {
    const r = checkUpstreamUrl(`https://${host}/v1`);
    expect(r.ok).toBe(false);
  });

  it('172.15.x 与 172.32.x 不属于私有段，应放行', () => {
    expect(checkUpstreamUrl('https://172.15.0.1/v1').ok).toBe(true);
    expect(checkUpstreamUrl('https://172.32.0.1/v1').ok).toBe(true);
  });

  it('localhost 在未开测试开关时被拒', () => {
    delete process.env[ENV_KEY];
    const r = checkUpstreamUrl('http://localhost:8080/v1');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('loopback_blocked');
  });

  it('IPv6 回环与链路本地被拒', () => {
    expect(checkUpstreamUrl('http://[::1]:8080/v1').ok).toBe(false);
    expect(checkUpstreamUrl('http://[fe80::1]/v1').ok).toBe(false);
    expect(checkUpstreamUrl('http://[fd00::1]/v1').ok).toBe(false);
  });

  it('IPv4 映射的 IPv6 也要拦（::ffff:127.0.0.1）', () => {
    const r = checkUpstreamUrl('http://[::ffff:127.0.0.1]/v1');
    expect(r.ok).toBe(false);
  });
});

describe('C. 本机 mock 上游的测试开关', () => {
  it('显式开启后 loopback 放行（仅限测试）', () => {
    process.env[ENV_KEY] = '1';
    const r = checkUpstreamUrl('http://127.0.0.1:9999/v1');
    expect(r.ok).toBe(true);
  });

  it('开关不影响其它内网段：10.x 仍然被拒', () => {
    process.env[ENV_KEY] = '1';
    const r = checkUpstreamUrl('https://10.0.0.1/v1');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('private_host');
  });

  it('开关值为其它字符串时不生效（避免误设即开）', () => {
    process.env[ENV_KEY] = 'true';
    expect(checkUpstreamUrl('http://127.0.0.1:9999/v1').ok).toBe(false);
  });
});

describe('D. 路径拼接（NFR-18）', () => {
  it('base 不带 /v1 时补全', () => {
    expect(buildUpstreamUrl('https://api.x.com', '/v1/chat/completions'))
      .toBe('https://api.x.com/v1/chat/completions');
  });

  it('base 已带 /v1 时不重复', () => {
    expect(buildUpstreamUrl('https://api.x.com/v1', '/v1/chat/completions'))
      .toBe('https://api.x.com/v1/chat/completions');
  });

  it('base 末尾多余斜杠被去掉', () => {
    expect(buildUpstreamUrl('https://api.x.com/v1///', '/v1/chat/completions'))
      .toBe('https://api.x.com/v1/chat/completions');
  });

  it('base 带非 v1 版本段（火山 /api/plan/v3）时去掉 path 的 /v1', () => {
    // 火山 Coding Plan 的 OpenAI 兼容端点是 /api/plan/v3，SDK 自己拼 /chat/completions。
    // 我们硬编码 path 为 /v1/chat/completions，必须去掉 /v1 才不会变成 /v3/v1/chat。
    expect(buildUpstreamUrl('https://ark.cn-beijing.volces.com/api/plan/v3', '/v1/chat/completions'))
      .toBe('https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions');
  });

  it('base 是版本化路径但无版本尾段（火山 Anthropic /api/plan）时仍补 /v1', () => {
    // 火山 Agent Plan 的 Anthropic 端点 base 是 /api/plan，官方拼 /v1/messages。
    // /api/plan 不以 /v\d+ 结尾，不能被误判成“版本已填”。
    expect(buildUpstreamUrl('https://ark.cn-beijing.volces.com/api/plan', '/v1/messages'))
      .toBe('https://ark.cn-beijing.volces.com/api/plan/v1/messages');
  });

  it('路径只能是固定几个，不接受任意 path（类型层面保证）', () => {
    // 这条断言是编译期的：buildUpstreamUrl 的第二个参数是字面量联合类型。
    // 运行时补一条正向验证，确认三个允许的路径都拼得对。
    expect(buildUpstreamUrl('https://api.x.com', '/v1/models')).toBe('https://api.x.com/v1/models');
    expect(buildUpstreamUrl('https://api.x.com', '/v1/messages')).toBe('https://api.x.com/v1/messages');
  });
});
