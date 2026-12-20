import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AccountView } from '@xiangqi/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLayout } from './AppLayout';
import {
  loadAccountService,
  setAccountServiceForTests,
  type AccountService,
} from '../services/account';
import { useAccountStore } from '../stores/account';

vi.mock('../session/bootstrap', () => ({ ensureSession: vi.fn(async () => {}) }));
vi.mock('../session/SessionBar', () => ({ SessionBar: () => null }));
vi.mock('./ConnectionBadge', () => ({ ConnectionBadge: () => null }));

const restored: AccountView = { accountId: 'old', email: 'old@example.test', elo: 1200 };
const newer: AccountView = { accountId: 'new', email: 'new@example.test', elo: 1300 };
let resolve: (value: AccountView | null) => void;
let reject: (reason: Error) => void;
let me: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useAccountStore.getState().setAccount(null);
  const pending = new Promise<AccountView | null>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  me = vi.fn(() => pending);
  setAccountServiceForTests({ me } as unknown as AccountService);
});
afterEach(() => {
  cleanup();
  setAccountServiceForTests(null);
  useAccountStore.getState().setAccount(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const mount = () =>
  render(
    <MemoryRouter>
      <AppLayout />
    </MemoryRouter>,
  );

describe('account bootstrap store and component guards', () => {
  it('restores the account returned by the service', async () => {
    mount();
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    await act(async () => resolve(restored));
    expect(useAccountStore.getState().account).toEqual(restored);
  });

  it.each(['login', 'logout'])('does not overwrite a newer %s state', async (action) => {
    mount();
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    useAccountStore.getState().setAccount(action === 'login' ? newer : null);
    await act(async () => resolve(restored));
    expect(useAccountStore.getState().account).toEqual(action === 'login' ? newer : null);
  });

  it('does not apply an old result after unmount', async () => {
    const view = mount();
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => resolve(restored));
    expect(useAccountStore.getState().account).toBeNull();
  });

  it('does not clear a newer login when restoration returns null', async () => {
    mount();
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    useAccountStore.getState().setAccount(newer);
    await act(async () => resolve(null));
    expect(useAccountStore.getState().account).toEqual(newer);
  });

  it('preserves account state on an operational failure', async () => {
    useAccountStore.getState().setAccount(newer);
    mount();
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    await act(async () => reject(new Error('network failure')));
    expect(useAccountStore.getState().account).toEqual(newer);
  });

  it('keeps the real service login state when a previous bootstrap response arrives late', async () => {
    vi.stubEnv('VITE_USE_MOCK', 'false');
    setAccountServiceForTests(null);
    vi.stubGlobal('navigator', {
      locks: { request: (_name: string, callback: () => Promise<unknown>) => callback() },
    });
    let finish!: (account: AccountView) => void;
    const oldResponse = new Promise<AccountView>((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith('/me') && ++reads === 1) {
        return { ok: true, status: 200, json: () => oldResponse } as Response;
      }
      return Response.json(newer);
    });
    vi.stubGlobal('fetch', fetch);
    mount();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const service = await loadAccountService();
    await act(async () => {
      const account = await service.login({
        email: newer.email,
        password: 'correct-password-123',
        remember: true,
      });
      useAccountStore.getState().setAccount(account);
      finish(restored);
    });
    expect(useAccountStore.getState().account).toEqual(newer);
    expect(await service.me()).toEqual(newer);
  });

  it('shows the login link when signed out and hides it when signed in', async () => {
    mount();
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('link', { name: 'Đăng nhập' })).toBeTruthy();

    await act(async () => resolve(restored));
    expect(screen.queryByRole('link', { name: 'Đăng nhập' })).toBeNull();
  });
});
