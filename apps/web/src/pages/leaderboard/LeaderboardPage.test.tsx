import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode, type LeaderboardEntry, type LeaderboardQuery } from '@xiangqi/shared';
import { ApiRequestError } from '../../lib/errors';
import { setLeaderboardServiceForTests, type LeaderboardService } from '../../services/leaderboard';
import { useAccountStore } from '../../stores/account';
import { LeaderboardPage } from './LeaderboardPage';

function makeEntry(rank: number, over: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    rank,
    nickname: `KyThu${rank}`,
    elo: 2500 - rank * 25,
    tier: rank <= 4 ? 'GRANDMASTER' : 'MASTER',
    matchesPlayed: 100 + rank,
    wins: 70,
    draws: 10,
    losses: 20 + rank,
    winRate: 70 / (100 + rank),
    recentForm: ['WIN', 'WIN', 'DRAW', 'WIN', 'LOSS'],
    achievedAt: '2026-11-10T09:00:00Z',
    ...over,
  };
}

function fakeService(total = 23, withMe = false) {
  const all = Array.from({ length: total }, (_, i) => makeEntry(i + 1));
  const service: LeaderboardService = {
    list: vi.fn(async (q: LeaderboardQuery) => {
      const needle = q.q?.toLowerCase() ?? '';
      const filtered = all.filter((e) => {
        if (q.tier !== 'ALL' && e.tier !== q.tier) return false;
        if (needle && !e.nickname.toLowerCase().includes(needle)) return false;
        return true;
      });
      const start = (q.page - 1) * q.pageSize;
      return {
        items: filtered.slice(start, start + q.pageSize),
        podium: all.slice(0, 3),
        me: withMe ? makeEntry(42, { nickname: 'MinhAnh', elo: 1284, tier: 'NOVICE' }) : null,
        page: q.page,
        pageSize: q.pageSize,
        total: filtered.length,
        updatedAt: '2026-12-15T01:00:00Z',
      };
    }),
  };
  setLeaderboardServiceForTests(service);
  return service;
}

function renderPage() {
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <LeaderboardPage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  setLeaderboardServiceForTests(null);
  useAccountStore.setState({ account: null });
  vi.useRealTimers();
});

describe('LeaderboardPage (US-44 / SCRUM-218)', () => {
  it('renders podium, ranked table columns (rank, nickname, Elo, matches) and signed-in banner', async () => {
    fakeService(23, true);
    renderPage();

    const table = await screen.findByRole('table');
    const row = within(table).getByText('KyThu1').closest('tr')!;
    expect(within(row).getByText('#1')).toBeTruthy();
    expect(within(row).getByText('2,475')).toBeTruthy();
    expect(within(row).getByText(/101 ván/)).toBeTruthy();

    expect(screen.getByLabelText('Top 3 kỳ thủ dẫn đầu')).toBeTruthy();
    const meBanner = screen.getByLabelText('Vị trí của bạn');
    expect(within(meBanner).getByText('MinhAnh')).toBeTruthy();
    expect(within(meBanner).getByText('#42')).toBeTruthy();
    expect(within(meBanner).getByRole('link', { name: 'Xem chi tiết' }).getAttribute('href')).toBe(
      '/profile',
    );
  });

  it('paginates and caches previously fetched pages', async () => {
    const svc = fakeService(23);
    renderPage();
    await screen.findByRole('table');

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await within(screen.getByRole('table')).findByText('KyThu11');
    expect(vi.mocked(svc.list).mock.calls.map(([q]) => q.page)).toEqual([1, 2]);

    fireEvent.click(screen.getByRole('button', { name: '1' }));
    await within(screen.getByRole('table')).findByText('KyThu1');
    expect(svc.list).toHaveBeenCalledTimes(2);
  });

  it('filters by tier and debounces search input', async () => {
    vi.useFakeTimers();
    const svc = fakeService(12);
    renderPage();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('table')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Lọc theo đẳng cấp'), {
      target: { value: 'MASTER' },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(within(screen.getByRole('table')).queryByText('KyThu1')).toBeNull();
    expect(within(screen.getByRole('table')).getByText('KyThu5')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Tìm kỳ thủ theo nickname'), {
      target: { value: 'KyThu6' },
    });
    expect(svc.list).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(svc.list).toHaveBeenCalledTimes(3);
    expect(within(screen.getByRole('table')).getByText('KyThu6')).toBeTruthy();
  });

  it('shows empty state when no players exist (UC-20 A1)', async () => {
    fakeService(0);
    renderPage();
    expect(await screen.findByText('Chưa có kỳ thủ nào trên bảng xếp hạng')).toBeTruthy();
  });

  it('keeps the current page visible and allows retry on a subsequent load error (UC-20 E1)', async () => {
    const svc = fakeService(23);
    vi.mocked(svc.list)
      .mockResolvedValueOnce({
        items: [makeEntry(1)],
        podium: [makeEntry(1)],
        me: null,
        page: 1,
        pageSize: 10,
        total: 23,
        updatedAt: '2026-12-15T01:00:00Z',
      })
      .mockRejectedValueOnce(
        new ApiRequestError({ code: ErrorCode.INTERNAL_ERROR, message: 'err' }),
      )
      .mockResolvedValueOnce({
        items: [makeEntry(11)],
        podium: [makeEntry(1)],
        me: null,
        page: 2,
        pageSize: 10,
        total: 23,
        updatedAt: '2026-12-15T01:00:00Z',
      });

    renderPage();
    await screen.findByRole('table');

    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Máy chủ đang gặp sự cố');
    });
    // Existing table data stays visible per UC-20 E1.
    expect(within(screen.getByRole('table')).getByText('KyThu1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await within(screen.getByRole('table')).findByText('KyThu11');

    // Cache remains active after a retry: revisiting page 1 then page 2 does not re-fetch.
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    await within(screen.getByRole('table')).findByText('KyThu1');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await within(screen.getByRole('table')).findByText('KyThu11');
    expect(svc.list).toHaveBeenCalledTimes(4);
  });

  it('refreshes and invalidates cache when signed-in account changes', async () => {
    const svc = fakeService(12, false);
    renderPage();
    await screen.findByRole('table');
    expect(screen.queryByLabelText('Vị trí của bạn')).toBeNull();

    vi.mocked(svc.list).mockResolvedValueOnce({
      items: [makeEntry(1)],
      podium: [makeEntry(1)],
      me: makeEntry(15, { nickname: 'MinhAnh', elo: 1450, tier: 'INTERMEDIATE' }),
      page: 1,
      pageSize: 10,
      total: 12,
      updatedAt: '2026-12-15T01:05:00Z',
    });

    await act(async () => {
      useAccountStore.setState({ account: { accountId: 'acc-1', email: 'a@b.vn', elo: 1450 } });
    });

    expect(await screen.findByLabelText('Vị trí của bạn')).toBeTruthy();
    expect(svc.list).toHaveBeenCalledTimes(2);
  });

  it('renders non-color form symbols for recent matches (NFR-16)', async () => {
    fakeService(5);
    renderPage();
    const table = await screen.findByRole('table');
    const form = within(table).getAllByRole('img', { name: /Phong độ 5 ván/ })[0]!;
    expect(form.textContent).toBe('✓✓=✓✕');
  });
});
