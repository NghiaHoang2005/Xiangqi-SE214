import type { AccountView } from '@xiangqi/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../lib/errors';
import { loadAccountService, setAccountServiceForTests } from './account';

const account: AccountView = { accountId: 'account-1', email: 'player@example.test', elo: 1200 };
const rejected = (status = 401, code = 'ACCESS_DENIED') =>
  Response.json({ code, message: code, requestId: 'test_request' }, { status });
const other: AccountView = { accountId: 'account-2', email: 'other@example.test', elo: 1300 };
const loginBody = { email: other.email, password: 'correct-password-123', remember: true };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

/** Models the browser's origin-wide exclusive queue, shared by independent tab modules. */
function locks() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request: vi.fn((_name: string, callback: () => Promise<unknown>) => {
      const next = tail.then(callback);
      tail = next.catch(() => {});
      return next;
    }),
  };
}

beforeEach(() => {
  vi.stubEnv('VITE_USE_MOCK', 'false');
  vi.stubGlobal('navigator', { locks: locks() });
  setAccountServiceForTests(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setAccountServiceForTests(null);
});

describe('real account service session restoration through apiFetch', () => {
  it('returns valid access without requesting a lock or refreshing', async () => {
    const fetch = vi.fn(async () => Response.json(account));
    vi.stubGlobal('fetch', fetch);
    expect(await (await loadAccountService()).me()).toEqual(account);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]).toEqual(expect.arrayContaining(['/api/auth/me']));
    expect(navigator.locks.request).not.toHaveBeenCalled();
  });

  it('single-flights concurrent callers, sends JSON with cookies and returns the restored account', async () => {
    const fetch = vi.fn(async (path: string, init: RequestInit) => {
      if (path.endsWith('/me')) return Response.json(null);
      expect(path).toBe('/api/auth/refresh');
      expect(init.method).toBe('POST');
      expect(init.body).toBe('{}');
      expect(init.credentials).toBe('include');
      expect(new Headers(init.headers).get('content-type')).toBe('application/json');
      expect(new Headers(init.headers).get('x-request-id')).toBeTruthy();
      return Response.json(account);
    });
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    const calls = Array.from({ length: 8 }, () => service.me());
    expect(calls.every((call) => call === calls[0])).toBe(true);
    expect(await Promise.all(calls)).toEqual(Array(8).fill(account));
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/auth/me',
      '/api/auth/me',
      '/api/auth/refresh',
    ]);
  });

  it('rechecks access after waiting for the lock and avoids redundant rotation', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json(null))
        .mockResolvedValueOnce(Response.json(account)),
    );
    expect(await (await loadAccountService()).me()).toEqual(account);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('coordinates independent tabs with a shared lock and updated cookie session', async () => {
    let valid = false;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/me')) return Response.json(valid ? account : null);
      expect(valid).toBe(false);
      valid = true;
      return Response.json(account);
    });
    vi.stubGlobal('fetch', fetch);
    // Reset modules to model two independent tabs while sharing the browser lock manager.
    vi.resetModules();
    const tabA = await import('./account');
    const serviceA = await tabA.loadAccountService();
    vi.resetModules();
    const tabB = await import('./account');
    const serviceB = await tabB.loadAccountService();
    expect(await Promise.all([serviceA.me(), serviceB.me()])).toEqual([account, account]);
    expect(fetch.mock.calls.filter(([path]) => path.endsWith('/refresh'))).toHaveLength(1);
  });

  it.each(['missing', 'expired', 'revoked', 'reuse'])(
    'returns null for %s refresh without a request loop',
    async () => {
      const fetch = vi.fn(async (path: string) =>
        path.endsWith('/me') ? Response.json(null) : rejected(),
      );
      vi.stubGlobal('fetch', fetch);
      expect(await (await loadAccountService()).me()).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['network', 'server', 'csrf'])(
    'propagates %s failures without retry or logout',
    async (failure) => {
      const fetch = vi.fn(async (path: string) => {
        if (path.endsWith('/me')) return Response.json(null);
        if (failure === 'network') throw new TypeError('connection lost');
        return failure === 'server' ? rejected(500, 'INTERNAL_ERROR') : rejected(403);
      });
      vi.stubGlobal('fetch', fetch);
      const service = await loadAccountService();
      const error = await service.me().catch((error) => error);
      expect(error.name).toBe('ApiRequestError');
      expect(error.error.code).toBe(
        failure === 'network'
          ? 'NETWORK_ERROR'
          : failure === 'server'
            ? 'INTERNAL_ERROR'
            : 'ACCESS_DENIED',
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      // Failure does not leave a permanently rejected single-flight promise behind.
      vi.mocked(fetch).mockImplementation(async () => Response.json(account));
      expect(await service.me()).toEqual(account);
    },
  );

  it('does not refresh when the initial Me request fails', async () => {
    const fetch = vi.fn(async () => rejected(500, 'INTERNAL_ERROR'));
    vi.stubGlobal('fetch', fetch);
    await expect((await loadAccountService()).me()).rejects.toBeInstanceOf(ApiRequestError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails safely without Web Locks rather than rotating uncoordinated', async () => {
    vi.stubGlobal('navigator', {});
    const fetch = vi.fn(async () => Response.json(null));
    vi.stubGlobal('fetch', fetch);
    await expect((await loadAccountService()).me()).rejects.toMatchObject({
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('holds login behind a pending refresh response and invalidates the old recovery', async () => {
    const response = deferred<Response>();
    let session: AccountView | null = null;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/me')) return Response.json(session);
      if (path.endsWith('/refresh')) {
        const result = await response.promise;
        session = account;
        return result;
      }
      session = other;
      return Response.json(other);
    });
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    const old = service.me().catch((error) => error);
    await vi.waitFor(() =>
      expect(fetch.mock.calls.some(([p]) => p.endsWith('/refresh'))).toBe(true),
    );
    const login = service.login(loginBody);
    const duringLogin = service.me();
    await Promise.resolve();
    expect(fetch.mock.calls.filter(([p]) => p.endsWith('/login'))).toHaveLength(0);
    response.resolve(Response.json(account));
    expect(await login).toEqual(other);
    expect((await old).error.message).toContain('superseded');
    expect(await duringLogin).toEqual(other);
    expect(await service.me()).toEqual(other);
    expect(fetch.mock.calls.filter(([p]) => p.endsWith('/refresh'))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([p]) => p.endsWith('/login'))).toHaveLength(1);
    expect(navigator.locks.request).toHaveBeenNthCalledWith(
      1,
      'xiangqi-account-refresh',
      expect.any(Function),
    );
    expect(navigator.locks.request).toHaveBeenNthCalledWith(
      2,
      'xiangqi-account-refresh',
      expect.any(Function),
    );
  });

  it('does not reuse an old Me response or let its finally clear a newer single-flight', async () => {
    const oldBody = deferred<AccountView>();
    const newBody = deferred<AccountView>();
    let reads = 0;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/login')) return Response.json(other);
      const body = ++reads === 1 ? oldBody : newBody;
      return { ok: true, status: 200, json: () => body.promise } as Response;
    });
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    const previous = service.me();
    const stale = previous.catch((error) => error);
    await service.login(loginBody);
    const fresh = service.me();
    expect(fresh).not.toBe(previous);
    oldBody.resolve(account);
    expect((await stale).error.message).toContain('superseded');
    expect(service.me()).toBe(fresh);
    newBody.resolve(other);
    expect(await fresh).toEqual(other);
  });

  it('waits for an accepted login before a new Me read without nesting the lock', async () => {
    const response = deferred<Response>();
    const fetch = vi.fn(async (path: string) =>
      path.endsWith('/login') ? response.promise : Response.json(other),
    );
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    const login = service.login(loginBody);
    const restored = service.me();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0][0]).toBe('/api/auth/login');
    response.resolve(Response.json(other));
    await login;
    expect(await restored).toEqual(other);
    expect(navigator.locks.request).toHaveBeenCalledTimes(1);
  });

  it('serializes refresh and login across independent tabs using the same lock', async () => {
    const response = deferred<Response>();
    let session: AccountView | null = null;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/me')) return Response.json(session);
      if (path.endsWith('/refresh')) {
        const result = await response.promise;
        session = account;
        return result;
      }
      session = other;
      return Response.json(other);
    });
    vi.stubGlobal('fetch', fetch);
    vi.resetModules();
    const tabA = await (await import('./account')).loadAccountService();
    vi.resetModules();
    const tabB = await (await import('./account')).loadAccountService();
    const restored = tabA.me();
    await vi.waitFor(() =>
      expect(fetch.mock.calls.some(([p]) => p.endsWith('/refresh'))).toBe(true),
    );
    const login = tabB.login(loginBody);
    await Promise.resolve();
    expect(fetch.mock.calls.filter(([p]) => p.endsWith('/login'))).toHaveLength(0);
    response.resolve(Response.json(account));
    await restored;
    expect(await login).toEqual(other);
    expect(await tabA.me()).toEqual(other);
    expect(session).toEqual(other);
  });

  it.each([true, false])('accepts only one login in a tab (Web Locks=%s)', async (supported) => {
    if (!supported) vi.stubGlobal('navigator', {});
    const response = deferred<Response>();
    const fetch = vi.fn(async () => response.promise);
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    const first = service.login(loginBody);
    await expect(service.login({ ...loginBody, email: account.email })).rejects.toMatchObject({
      error: { code: 'INTERNAL_ERROR' },
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    response.resolve(Response.json(other));
    expect(await first).toEqual(other);
    vi.mocked(fetch).mockImplementation(async () => Response.json(account));
    expect(await service.login({ ...loginBody, email: account.email })).toEqual(account);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['login', 'refresh'])('releases the shared lock after a failed %s', async (failure) => {
    let fail = true;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/me')) return Response.json(null);
      if (fail) {
        fail = false;
        return rejected(500, 'INTERNAL_ERROR');
      }
      return Response.json(other);
    });
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    await expect(
      failure === 'login' ? service.login(loginBody) : service.me(),
    ).rejects.toMatchObject({ status: 500 });
    expect(await service.login(loginBody)).toEqual(other);
  });

  it('keeps ordinary login usable without Web Locks while refusing refresh', async () => {
    vi.stubGlobal('navigator', {});
    let session: AccountView | null = null;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/me')) return Response.json(session);
      expect(path).toBe('/api/auth/login');
      session = other;
      return Response.json(other);
    });
    vi.stubGlobal('fetch', fetch);
    const service = await loadAccountService();
    await expect(service.me()).rejects.toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(await service.login(loginBody)).toEqual(other);
    expect(await service.me()).toEqual(other);
    expect(fetch.mock.calls.some(([p]) => p.endsWith('/refresh'))).toBe(false);
  });
});
