import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryItem, HistoryQuery, HistorySummary } from '@xiangqi/shared';
import { ApiRequestError } from '../../lib/errors';
import { setHistoryServiceForTests, type HistoryService } from '../../services/history';
import { useAccountStore } from '../../stores/account';
import { useSessionStore } from '../../stores/session';
import { HistoryPage } from './HistoryPage';

const SUMMARY: HistorySummary = {
  rangeDays: 30,
  total: 23,
  wins: 12,
  draws: 3,
  losses: 8,
  winRate: 12 / 23,
  winRateDelta: 0.042,
  recentForm: ['WIN', 'WIN', 'LOSS', 'WIN', 'DRAW'],
  rating: { elo: 1284, peak: 1310, tier: 'Hạng Vàng', level: 4, weeklyDelta: 32 },
  report: { month: 11, side: 'RED', opening: 'Pháo Đầu', winRate: 0.714, accuracy: null },
};

function item(i: number, over: Partial<HistoryItem> = {}): HistoryItem {
  return {
    matchId: `m${i}`,
    code: `M-${9800 + i}`,
    mode: 'PVP_RANKED',
    timeControl: { initialMinutes: 10, incrementSeconds: 5 },
    mySide: 'RED',
    opponent: {
      kind: 'HUMAN',
      name: `Player${i}`,
      rating: 1268,
      aiDifficulty: null,
      aiApproxRating: null,
    },
    outcome: 'WIN',
    endReason: 'RESIGN',
    eloDelta: 16,
    plies: 38,
    durationMs: 1005_000,
    startedAt: '2026-11-19T06:58:00Z',
    endedAt: '2026-11-19T07:15:00Z',
    ...over,
  };
}

function fakeService(total = 23) {
  const all = Array.from({ length: total }, (_, i) => item(i + 1));
  const service: HistoryService = {
    list: vi.fn(async (q: HistoryQuery) => {
      const hits = all.filter(
        (it) => !q.q || it.opponent.name.toLowerCase().includes(q.q.toLowerCase()),
      );
      return {
        items: hits.slice((q.page - 1) * q.pageSize, q.page * q.pageSize),
        page: q.page,
        pageSize: q.pageSize,
        total: hits.length,
      };
    }),
    summary: vi.fn(async () => ({ ...SUMMARY, total })),
    exportPgn: vi.fn(async () => ({ filename: 'x.pgn', pgn: '' })),
  };
  setHistoryServiceForTests(service);
  return service;
}

function renderPage() {
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <HistoryPage />
    </MemoryRouter>,
  );
}

const table = () => screen.getByRole('table');

beforeEach(() => {
  useSessionStore.setState({ status: 'ready', session: null, error: null });
});
afterEach(() => {
  cleanup();
  useAccountStore.setState({ account: null });
  setHistoryServiceForTests(null);
  vi.useRealTimers();
});

describe('HistoryPage (US-35)', () => {
  it('uses the signed-in account Elo when ranked summary details are unavailable', async () => {
    const service = fakeService();
    vi.mocked(service.summary).mockResolvedValue({ ...SUMMARY, rating: null });
    useAccountStore.setState({ account: { accountId: 'a', email: 'a@example.test', elo: 1231 } });
    renderPage();
    await within(table()).findByText('Player1');
    expect(screen.getByText('1,231')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Đăng nhập' })).toBeNull();
    expect(screen.queryByText('Chưa có Elo')).toBeNull();
  });
  it('shows mode, time, result, opponent and side for each match (AC)', async () => {
    fakeService();
    renderPage();
    const row = (await within(table()).findByText('Player1')).closest('tr')!;
    expect(within(row).getByText('Đấu xếp hạng')).toBeTruthy();
    expect(within(row).getByText('#M-9801')).toBeTruthy();
    expect(within(row).getByText('Thắng (+16 Elo)')).toBeTruthy();
    expect(within(row).getByText('Phe Đỏ (Đi trước)')).toBeTruthy();
    expect(within(row).getByText('1268 Elo')).toBeTruthy();
    expect(
      within(row)
        .getByRole('link', { name: /Xem lại/ })
        .getAttribute('href'),
    ).toBe('/history/m1');
    expect(screen.getByText('1,284')).toBeTruthy();
    expect(screen.getByText(/Báo cáo hiệu suất chiến thuật tháng 11/)).toBeTruthy();
    expect(screen.getByText(/khai cuộc Pháo Đầu/)).toBeTruthy();
    expect(screen.queryByText(/độ chính xác nước đi trung bình/)).toBeNull();
  });

  it('fetches the summary once per range, not on every page', async () => {
    const service = fakeService();
    renderPage();
    await within(table()).findByText('Player1');
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    await within(table()).findByText('Player11');
    expect(service.summary).toHaveBeenCalledTimes(1);
    expect(vi.mocked(service.list).mock.calls.map(([q]) => q.page)).toEqual([1, 2]);

    // Back to page 1: already loaded, no new request.
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    await within(table()).findByText('Player1');
    expect(service.list).toHaveBeenCalledTimes(2);
  });

  it('searches once after the player stops typing', async () => {
    const service = fakeService();
    renderPage();
    await within(table()).findByText('Player1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const box = screen.getByRole('searchbox', { name: /Tìm theo tên đối thủ/ });
    for (const text of ['P', 'Pl', 'Player2']) fireEvent.change(box, { target: { value: text } });
    act(() => vi.advanceTimersByTime(400));
    vi.useRealTimers();
    await waitFor(() => expect(vi.mocked(service.list).mock.calls.at(-1)![0].q).toBe('Player2'));
    expect(vi.mocked(service.list).mock.calls.filter(([q]) => q.q)).toHaveLength(1);
  });

  it('shows an empty state with links to start a match (UC-11 A1)', async () => {
    fakeService(0);
    renderPage();
    expect(await screen.findByText('Chưa có ván nào trong 30 ngày qua.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chơi với bạn' })).toBeTruthy();
  });

  it('shows the error in Vietnamese and retries (UC-11 E2)', async () => {
    const service = fakeService();
    vi.mocked(service.list).mockRejectedValueOnce(
      new ApiRequestError({ code: 'NETWORK_ERROR', message: 'down' }),
    );
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toContain('Không kết nối được máy chủ');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await within(table()).findByText('Player1')).toBeTruthy();
  });

  it('loads older matches on mobile by appending the next page', async () => {
    const service = fakeService();
    renderPage();
    // The mobile list is hidden by CSS at the default (desktop) width, hence hidden: true.
    const cards = await screen.findByRole('list', { name: 'Danh sách ván đấu', hidden: true });
    await within(cards).findByText('Player1');
    fireEvent.click(
      await screen.findByRole('button', { name: /Tải thêm ván cờ cũ hơn/, hidden: true }),
    );
    await within(cards).findByText('Player11');
    expect(within(cards).getByText('Player1')).toBeTruthy();
    expect(vi.mocked(service.list).mock.calls.map(([q]) => q.page)).toEqual([1, 2]);
  });

  it('shows no Elo delta outside ranked games (FR-40)', async () => {
    const service = fakeService(1);
    vi.mocked(service.list).mockResolvedValue({
      items: [
        item(1, {
          mode: 'PVP',
          eloDelta: null,
          outcome: 'LOSS',
          opponent: { ...item(1).opponent, rating: null },
        }),
      ],
      page: 1,
      pageSize: 10,
      total: 1,
    });
    renderPage();
    const row = (await within(table()).findByText('Player1')).closest('tr')!;
    expect(within(row).getByText('Thua')).toBeTruthy();
  });
});
