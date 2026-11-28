/**
 * 插件投递桥的回归（D-31）。
 *
 * 这一层的失效方式都很隐蔽：**它不该抛错，而该给出可归类的失败**。
 * 抛错会被上层当成"未知异常"，最后变成一个 500，而使用者
 * 完全看不出是"没登录"还是"上游 500"。
 */
import { describe, it, expect } from 'vitest';
import { preparePluginDispatch, isPluginLocalFailure, type CredentialStorePort, type LoadedRuntimePlugin, type RuntimePluginInstance } from '@airouter/plugins';

function store(initial: Record<string, unknown> | null): CredentialStorePort & { saved: unknown[] } {
  const saved: unknown[] = [];
  return {
    saved,
    get: async () => initial as never,
    save: async (_p, _pr, next) => {
      saved.push(next);
    },
  };
}

/** 只带 auth.loader 的最小插件 */
function pluginWithLoader(opts: {
  capturedAuth?: { value: unknown };
  refresh?: (a: Record<string, unknown>) => Promise<Record<string, unknown>>;
  loaderThrows?: boolean;
}): LoadedRuntimePlugin {
  const inst = {
    auth: {
      provider: 'demo',
      ...(opts.refresh ? { refresh: opts.refresh as never } : {}),
      async loader(getAuth: () => Promise<unknown>) {
        const auth = await getAuth();
        if (opts.capturedAuth) opts.capturedAuth.value = auth;
        if (opts.loaderThrows) throw new Error('loader blew up');
        /* 插件在没拿到 access 时返回 `{}`（AutoClaw 就是这样） */
        if (!(auth as { access?: string } | undefined)?.access) return {};
        return { baseURL: 'https://up.example.com', fetch: async () => new Response('{}') };
      },
    },
  } as unknown as RuntimePluginInstance;
  return {
    id: 'demo',
    providers: ['demo'],
    sha256: 'a'.repeat(64),
    instance: inst,
    perProvider: new Map([['demo', inst]]),
    /** D-51：夹具里默认"名字对得上"，需要测不一致时用例自己传 */
    providerMismatch: [],
  };
}

const baseInput = {
  pluginId: 'demo',
  provider: 'demo',
};

describe('A. 未登录', () => {
  it('没有凭据 → not_logged_in，并说明去登录', async () => {
    const r = await preparePluginDispatch({
      store: store(null),
      plugin: pluginWithLoader({}),
      ...baseInput,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('not_logged_in');
      expect(r.reason).toContain('login');
    }
  });

  it('not_logged_in 属于"插件本地失败"（不得记熔断）', () => {
    /**
     * 若被记进熔断，会按 auth 类冻结 1 小时 ——
     * 使用者登录完之后还要干等一小时，而重启进程立刻就好。
     */
    expect(isPluginLocalFailure('not_logged_in')).toBe(true);
    expect(isPluginLocalFailure('refresh_failed')).toBe(true);
    expect(isPluginLocalFailure('loader_failed')).toBe(true);
    expect(isPluginLocalFailure('plugin_not_loaded')).toBe(true);
    /* 上游真实的失败必须照常记，否则熔断就失效了 */
    expect(isPluginLocalFailure('http_5xx')).toBe(false);
    expect(isPluginLocalFailure('timeout')).toBe(false);
    expect(isPluginLocalFailure('rate_limited')).toBe(false);
  });
});

describe('B. 未过期：直接用，不续期', () => {
  it('把凭据按插件期望的形状交给 loader（type 必须是 oauth）', async () => {
    const captured = { value: undefined as unknown };
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000,
        accountId: 'me',
        meta: { device_id: 'dev-1' },
      }),
      plugin: pluginWithLoader({ capturedAuth: captured }),
      ...baseInput,
    });
    expect(r.ok).toBe(true);

    const auth = captured.value as Record<string, unknown>;
    /**
     * `type: 'oauth'` 是关键：插件在 loader 里会判
     * `auth?.type !== "oauth"` 就直接返回 `{}`（表示未登录）。
     * 传 'api' 会让一份完全正常的凭据被当成未登录，
     * 而错误信息只说"没有 fetch 可用"，完全指不到真正原因。
     */
    expect(auth.type).toBe('oauth');
    expect(auth.access).toBe('at');
    expect(auth.refresh).toBe('rt');
    /* meta 必须摊平回顶层：AutoClaw 续期强依赖 device_id claim */
    expect(auth.device_id).toBe('dev-1');
  });

  it('returns fetch 与 baseUrl（供流式/非流式各自选上游函数）', async () => {
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'at', refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000, accountId: null, meta: null,
      }),
      plugin: pluginWithLoader({}),
      ...baseInput,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(typeof r.fetch).toBe('function');
      expect(r.baseUrl).toBe('https://up.example.com');
    }
  });
});

describe('C. 快过期：先续期再投递', () => {
  it('剩余寿命 < 60s 就续，并把新三件套写回', async () => {
    const captured = { value: undefined as unknown };
    const st = store({
      accessToken: 'old-at', refreshToken: 'old-rt',
      expiresAt: Date.now() + 10_000, accountId: 'me', meta: { device_id: 'dev-1' },
    });

    const r = await preparePluginDispatch({
      store: st,
      plugin: pluginWithLoader({
        capturedAuth: captured,
        refresh: async () => ({ access: 'new-at', refresh: 'new-rt', expires: Date.now() + 3600_000 }),
      }),
      ...baseInput,
    });
    expect(r.ok).toBe(true);

    /* 投递给插件的必须是**新的** access */
    expect((captured.value as Record<string, unknown>).access).toBe('new-at');
    expect(st.saved).toHaveLength(1);
    const saved = st.saved[0] as Record<string, unknown>;
    expect(saved.accessToken).toBe('new-at');
    /**
     * 新 refresh 必须落库：OAuth 的 refresh 是**一次性**的，
     * 旧的在续期时已被上游作废。丢新的等于下次过期只能重新登录。
     */
    expect(saved.refreshToken).toBe('new-rt');
    /* meta 不能被续期覆盖掉 */
    expect(saved.meta).toEqual({ device_id: 'dev-1' });
  });

  it('续期没返回 refresh 时保留旧的（合并而非替换）', async () => {
    const st = store({
      accessToken: 'old', refreshToken: 'old-rt',
      expiresAt: Date.now() + 1000, accountId: null, meta: null,
    });
    await preparePluginDispatch({
      store: st,
      plugin: pluginWithLoader({
        /* 只给 access，不给 refresh —— 有些供应商就是这样 */
        /*
       * 只给 access。注意 refreshRuntimeAuth 是**合并**而非替换，
       * 所以这里得到的 refresh 仍是旧的 'old-rt' —— 这正是想要的：
       * 插件没给新 refresh 时不能把它抹掉（旧的可能仍然有效，
       * 抹掉就等于让下次过期无法续期）。
       */
      refresh: async () => ({ access: 'new-at', expires: Date.now() + 3600_000 }),
      }),
      ...baseInput,
    });
    const saved = st.saved[0] as Record<string, unknown>;
    expect(saved.accessToken).toBe('new-at');
    expect(saved.refreshToken).toBe('old-rt');
  });

  it('已过期且无 refresh 能力 → refresh_failed，不拿过期 token 去撞上游', async () => {
    /**
     * 拿过期 token 投递只会得到 401，然后被熔断当成鉴权失败冻结一小时。
     * 直接说"需要重新登录"比那好得多。
     */
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'expired', refreshToken: null,
        expiresAt: Date.now() - 1000, accountId: null, meta: null,
      }),
      plugin: pluginWithLoader({}),
      ...baseInput,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('refresh_failed');
      expect(r.reason).toContain('log in again');
    }
  });

  it('续期抛错且已过期 → reason 带上真实错误，且不超过落库上限', async () => {
    /**
     * 过去这里写 `.catch(() => undefined)`，插件抛的错被整个吞掉，
     * 日志只剩"log in again"。根因是一次性 token 作废还是网络不通，
     * 事后完全查不出来。cause 必须进 reason —— 它随 failureCandidates 落库。
     */
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'expired', refreshToken: 'rt',
        expiresAt: Date.now() - 1000, accountId: null, meta: null,
      }),
      plugin: pluginWithLoader({
        refresh: async () => { throw new Error('STS5.1806 refresh token has been used'); },
      }),
      ...baseInput,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('refresh_failed');
      expect(r.reason).toContain('STS5.1806');
      expect(r.reason).toContain('log in again');
      /* capFailureCandidates 截到 120：真实原因不能被自己的前缀切掉 */
      expect(r.reason.length).toBeLessThanOrEqual(120);
    }
  });

  /**
   * ── D-50：`expiresAt: 0` 不能被当成"1970 年就过期了" ──
   *
   * 仓储层已经归一化（0 → null），但这里**故意绕过仓储**直接给 0，
   * 因为 `CredentialStorePort` 是个端口，将来可能接别的实现
   * （内存替身、别的存储后端）。投递层若只信端口给的原始值，
   * 换实现就会把同一个 bug 带回来。
   *
   * catpaw 就是这么踩的：插件 `expires: 0` 表示"没有固定过期时间"
   * （它没有 refresh 概念，每次请求重读桌面端 auth.json），
   * 而我们把它当时间戳，于是刚登录成功就报
   * `expired at 1970-01-01T00:00:00.000Z ... log in again` ——
   * 而重新登录还是 0，永远出不来。
   */
  it('expiresAt=0 视为"没有过期信息"，照常投递而不是报 refresh_failed', async () => {
    const captured = { value: undefined as unknown };
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'session-token', refreshToken: null,
        expiresAt: 0, accountId: 'Qeh901654037', meta: null,
      }),
      plugin: pluginWithLoader({ capturedAuth: captured }),
      ...baseInput,
    });
    expect(r.ok).toBe(true);
    /** 投递时也不该把 0 塞回给插件 —— 那等于告诉它"1970 年过期" */
    expect((captured.value as Record<string, unknown>).expires).toBeUndefined();
  });

  it('续期抛错时，若尚未过期则继续用旧 token（不因一次刷新失败而中断）', async () => {
    const captured = { value: undefined as unknown };
    const st = store({
      accessToken: 'still-ok', refreshToken: 'rt',
      expiresAt: Date.now() + 30_000, accountId: null, meta: null,
    });
    const r = await preparePluginDispatch({
      store: st,
      plugin: pluginWithLoader({
        capturedAuth: captured,
        refresh: async () => { throw new Error('network down'); },
      }),
      ...baseInput,
    });
    expect(r.ok).toBe(true);
    expect((captured.value as Record<string, unknown>).access).toBe('still-ok');
    /* 没续成功就不该写库（写了会把好凭据覆盖成空） */
    expect(st.saved).toHaveLength(0);
  });
});

describe('D. 插件侧失败', () => {
  it('loader 返回空（没 fetch）→ loader_failed 并指明原因', async () => {
    const r = await preparePluginDispatch({
      store: store({
        accessToken: '', refreshToken: null,
        expiresAt: null, accountId: null, meta: null,
      }),
      plugin: pluginWithLoader({}),
      ...baseInput,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('loader_failed');
  });

  it('loader 抛错 → loader_failed 而不是让异常冒到路由层', async () => {
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'at', refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000, accountId: null, meta: null,
      }),
      plugin: pluginWithLoader({ loaderThrows: true }),
      ...baseInput,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('loader_failed');
      expect(r.reason).toContain('blew up');
    }
  });

  it('插件没有 auth.loader → loader_failed（不是静默成功）', async () => {
    const p: LoadedRuntimePlugin = {
      id: 'demo', providers: ['demo'], sha256: '', instance: { auth: { provider: 'demo' } }, perProvider: new Map(),
    /** D-51：夹具里默认"名字对得上"，需要测不一致时用例自己传 */
    providerMismatch: [],
    };
    const r = await preparePluginDispatch({
      store: store({
        accessToken: 'at', refreshToken: null,
        expiresAt: null, accountId: null, meta: null,
      }),
      plugin: p,
      ...baseInput,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.kind).toBe('loader_failed');
  });
});
