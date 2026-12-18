import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, type EloHistoryItem, type EloHistoryQuery } from '@xiangqi/shared';
import { ApiRequestError } from '../../lib/errors';
import { paths } from '../../routes';
import { setAccountServiceForTests, type AccountService } from '../../services/account';
import { setEloHistoryServiceForTests, type EloHistoryService } from '../../services/eloHistory';
import { useAccountStore } from '../../stores/account';
import { ProfilePage } from './ProfilePage';

function makeItem(i: number, over: Partial<EloHistoryItem> = {}): EloHistoryItem {
  return {
    matchId: `ranked-${i}`,
    code: `M-R${String(i).padStart(3, '0')}`,
    opponentName: `DoiThu${i}`,
    opponentElo: 1260 + i,
    mySide: i % 2 === 0 ? 'RED' : 'BLACK',
    outcome: i % 3 === 0 ? 'LOSS' : 'WIN',
    endReason: 'CHECKMATE',
    eloBefore: 1250 + i,
    eloAfter: 1266 + i,
    eloDelta: 16,
    endedAt: '2026-12-10T10:00:00Z',
    ...over,
  };
}

function fakeEloService(total = 15) {
  const all = Array.from({ length: total }, (_, i) => makeItem(i + 1));
  const svc: EloHistoryService = {
    list: vi.fn(async (q: EloHistoryQuery) => {
      const start = (q.page - 1) * q.pageSize;
      return {
        summary: {
          nickname: 'minhanh',
          elo: 1284,
          peakElo: 1310,
          lowestElo: 1184,
          totalRanked: total,
          wins: Math.ceil(total * 0.6),
          draws: 1,
          losses: Math.max(0, total - Math.ceil(total * 0.6) - 1),
          winRate: total > 0 ? 0.6 : 0,
          netDelta: 84,
        },
        items: all.slice(start, start + q.pageSize),
        page: q.page,
        pageSize: q.pageSize,
        total,
      };
    }),
  };
  setEloHistoryServiceForTests(svc);
  return svc;
}

function mockAccount(meResult: { accountId: string; email: string; elo: number } | null) {
  const acc: AccountService = {
    register: vi.fn(),
    login: vi.fn(),
    requestPasswordReset: vi.fn(),
    me: vi.fn(async () => meResult),
    logout: vi.fn(),
  };
  setAccountServiceForTests(acc);
  return acc;
}

function renderWithRouter() {
  return render(
    <MemoryRouter
      initialEntries={[paths.profile]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Routes>
        <Route path={paths.profile} element={<ProfilePage />} />
        <Route path={paths.login} element={<h1>Đăng nhập</h1>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  setEloHistoryServiceForTests(null);
  setAccountServiceForTests(null);
  useAccountStore.setState({ account: null });
});

describe('ProfilePage (US-45 / SCRUM-220)', () => {
  it('redirects unauthenticated guests to /login (UC-20 A2)', async () => {
    mockAccount(null);
    fakeEloService();
    renderWithRouter();

    expect(await screen.findByRole('heading', { name: 'Đăng nhập' })).toBeTruthy();
  });

  it('redirects to /login when API returns ACCESS_DENIED', async () => {
    useAccountStore.setState({ account: { accountId: 'a1', email: 'a@b.vn', elo: 1284 } });
    const svc = fakeEloService();
    vi.mocked(svc.list).mockRejectedValueOnce(
      new ApiRequestError({ code: ErrorCode.ACCESS_DENIED, message: 'unauthorized' }),
    );
    renderWithRouter();

    expect(await screen.findByRole('heading', { name: 'Đăng nhập' })).toBeTruthy();
    expect(useAccountStore.getState().account).toBeNull();
  });

  it('displays result, Elo before, Elo after, delta and replay links (FR-39)', async () => {
    useAccountStore.setState({ account: { accountId: 'a1', email: 'a@b.vn', elo: 1284 } });
    fakeEloService(15);
    renderWithRouter();

    const table = await screen.findByRole('table');
    const row = within(table).getByText('DoiThu1').closest('tr')!;
    expect(within(row).getByText(/Thắng/)).toBeTruthy();
    expect(within(row).getByText('1,251')).toBeTruthy();
    expect(within(row).getByText('1,267')).toBeTruthy();
    expect(within(row).getByText('▲ +16')).toBeTruthy();
    expect(
      within(row)
        .getByRole('link', { name: /Xem lại/ })
        .getAttribute('href'),
    ).toBe('/history/ranked-1');
  });

  it('paginates, caches pages, and retries after load error', async () => {
    useAccountStore.setState({ account: { accountId: 'a1', email: 'a@b.vn', elo: 1284 } });
    const svc = fakeEloService(15);
    renderWithRouter();

    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await within(screen.getByRole('table')).findByText('DoiThu11');

    fireEvent.click(screen.getByRole('button', { name: '1' }));
    await within(screen.getByRole('table')).findByText('DoiThu1');
    expect(svc.list).toHaveBeenCalledTimes(2);

    // Retry after transient error on fresh page load
    cleanup();
    useAccountStore.setState({ account: { accountId: 'a1', email: 'a@b.vn', elo: 1284 } });
    vi.mocked(svc.list).mockRejectedValueOnce(
      new ApiRequestError({ code: ErrorCode.INTERNAL_ERROR, message: 'boom' }),
    );
    renderWithRouter();
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Máy chủ đang gặp sự cố');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByRole('table');
  });

  it('shows empty state when the account has no ranked matches yet', async () => {
    useAccountStore.setState({ account: { accountId: 'a1', email: 'a@b.vn', elo: 1200 } });
    fakeEloService(0);
    renderWithRouter();

    expect(await screen.findByText('Chưa có trận đấu xếp hạng nào')).toBeTruthy();
  });

  it('loads profile for remembered users when me() resolves on initial boot', async () => {
    mockAccount({ accountId: 'a1', email: 'a@b.vn', elo: 1284 });
    fakeEloService(12);
    renderWithRouter();

    expect(await screen.findByRole('table')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Đăng nhập' })).toBeNull();
  });

  it('stays on profile with retry button on transient me() failure', async () => {
    const acc = mockAccount(null);
    vi.mocked(acc.me)
      .mockRejectedValueOnce(new ApiRequestError({ code: 'NETWORK_ERROR', message: 'offline' }))
      .mockResolvedValueOnce({ accountId: 'a1', email: 'a@b.vn', elo: 1284 });
    fakeEloService(5);
    renderWithRouter();

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Không kết nối được máy chủ');
    });
    expect(screen.queryByRole('heading', { name: 'Đăng nhập' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('table')).toBeTruthy();
  });

  it('preserves page 1 on paging error and recovers via pager button', async () => {
    useAccountStore.setState({ account: { accountId: 'a1', email: 'a@b.vn', elo: 1284 } });
    const svc = fakeEloService(15);
    vi.mocked(svc.list)
      .mockResolvedValueOnce({
        summary: {
          nickname: 'minhanh',
          elo: 1284,
          peakElo: 1310,
          lowestElo: 1184,
          totalRanked: 15,
          wins: 9,
          draws: 1,
          losses: 5,
          winRate: 0.6,
          netDelta: 84,
        },
        items: [makeItem(1)],
        page: 1,
        pageSize: 10,
        total: 15,
      })
      .mockRejectedValueOnce(
        new ApiRequestError({ code: ErrorCode.INTERNAL_ERROR, message: 'err' }),
      )
      .mockResolvedValueOnce({
        summary: {
          nickname: 'minhanh',
          elo: 1284,
          peakElo: 1310,
          lowestElo: 1184,
          totalRanked: 15,
          wins: 9,
          draws: 1,
          losses: 5,
          winRate: 0.6,
          netDelta: 84,
        },
        items: [makeItem(11)],
        page: 2,
        pageSize: 10,
        total: 15,
      });

    renderWithRouter();
    await within(await screen.findByRole('table')).findByText('DoiThu1');

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Máy chủ đang gặp sự cố');
    });
    expect(within(screen.getByRole('table')).getByText('DoiThu1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sau' }));
    await within(screen.getByRole('table')).findByText('DoiThu11');
  });
});
