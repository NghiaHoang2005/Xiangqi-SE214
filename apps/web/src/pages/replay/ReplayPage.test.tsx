import { INITIAL_FEN } from '@xiangqi/rules';
import type { ReplayView } from '@xiangqi/shared';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../lib/errors';
import { setReplayServiceForTests, type ReplayService } from '../../services/replay';
import { useSessionStore } from '../../stores/session';
import { ReplayPage } from './ReplayPage';

const sq = (file: number, rank: number) => ({ file, rank });

const VIEW: ReplayView = {
  matchId: 'm1',
  code: 'M-9821',
  mode: 'PVP_RANKED',
  timeControl: { initialMinutes: 10, incrementSeconds: 5 },
  mySide: 'RED',
  players: {
    RED: { kind: 'HUMAN', name: null, rating: 1284, eloDelta: 16, aiDifficulty: null },
    BLACK: { kind: 'HUMAN', name: 'TranHaoNam', rating: 1268, eloDelta: -16, aiDifficulty: null },
  },
  result: { winner: 'RED', endReason: 'RESIGN' },
  opening: 'Thuận Pháo Đối Trận',
  initialFen: INITIAL_FEN,
  moves: [
    {
      ply: 1,
      side: 'RED',
      from: sq(7, 2),
      to: sq(4, 2),
      capture: null,
      clocks: { redMs: 595_000, blackMs: 600_000 },
      atMs: 10_000,
    },
    {
      ply: 2,
      side: 'BLACK',
      from: sq(7, 9),
      to: sq(6, 7),
      capture: null,
      clocks: { redMs: 595_000, blackMs: 590_000 },
      atMs: 25_000,
    },
    {
      ply: 3,
      side: 'RED',
      from: sq(7, 0),
      to: sq(6, 2),
      capture: null,
      clocks: { redMs: 580_000, blackMs: 590_000 },
      atMs: 40_000,
    },
  ],
  startedAt: '2026-11-19T07:15:00Z',
  endedAt: '2026-11-19T07:16:00Z',
};

function fake(get: ReplayService['get'] = async () => VIEW) {
  const service: ReplayService = { get: vi.fn(get) };
  setReplayServiceForTests(service);
  return service;
}

function renderPage() {
  return render(
    <MemoryRouter
      initialEntries={['/history/m1']}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Routes>
        <Route path="/history/:matchId" element={<ReplayPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const step = () => screen.getByText(/^Nước \d+ \/ 3$/).textContent;

beforeEach(() => {
  useSessionStore.setState({ status: 'ready', session: null, error: null });
});
afterEach(() => {
  cleanup();
  setReplayServiceForTests(null);
  vi.useRealTimers();
});

describe('ReplayPage (US-36)', () => {
  it('loads the match once and steps first / previous / next / last on the client', async () => {
    const service = fake();
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Xem lại ván đấu: #M-9821' })).toBeTruthy();
    expect(step()).toBe('Nước 3 / 3');

    fireEvent.click(screen.getByRole('button', { name: 'Về nước đầu' }));
    expect(step()).toBe('Nước 0 / 3');
    expect(screen.getByRole('button', { name: 'Nước trước' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Nước sau' }));
    expect(step()).toBe('Nước 1 / 3');
    fireEvent.click(screen.getByRole('button', { name: 'Đến nước cuối' }));
    expect(step()).toBe('Nước 3 / 3');
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(step()).toBe('Nước 2 / 3');

    expect(service.get).toHaveBeenCalledTimes(1);
  });

  it('rebuilds the board of each ply and keeps it read-only (AC)', async () => {
    fake();
    renderPage();
    await screen.findByRole('heading', { name: /Xem lại ván đấu/ });
    const board = () => screen.getByRole('region', { name: /Bàn cờ tướng/ });
    fireEvent.click(screen.getByRole('button', { name: 'Về nước đầu' }));
    const before = board().innerHTML;
    fireEvent.click(screen.getByRole('button', { name: 'Nước sau' }));
    expect(board().innerHTML).not.toBe(before);
    fireEvent.click(screen.getByRole('button', { name: 'Nước trước' }));
    expect(board().innerHTML).toBe(before);
    // No piece is a button: nothing on the board can be moved.
    expect(within(board()).queryAllByRole('button')).toHaveLength(0);
  });

  it('shows the score sheet in Vietnamese notation and jumps to a move', async () => {
    fake();
    renderPage();
    const sheet = await screen.findByRole('list', { name: 'Biên bản ván đấu' });
    fireEvent.click(within(sheet).getByRole('button', { name: 'P2–5 (Pháo 2 bình 5)' }));
    expect(step()).toBe('Nước 1 / 3');
    expect(within(sheet).getByRole('button', { name: 'M8.7 (Mã 8 tiến 7)' })).toBeTruthy();
    expect(screen.getByText('+16')).toBeTruthy();
  });

  it('autoplays to the end and stops', async () => {
    fake();
    renderPage();
    await screen.findByRole('heading', { name: /Xem lại ván đấu/ });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Về nước đầu' }));
    fireEvent.click(screen.getByRole('button', { name: '2.0×' }));
    fireEvent.click(screen.getByRole('button', { name: 'Tự động phát' }));
    for (let i = 0; i < 3; i++) act(() => vi.advanceTimersByTime(500));
    expect(step()).toBe('Nước 3 / 3');
    act(() => vi.advanceTimersByTime(500));
    expect(screen.getByRole('button', { name: 'Tự động phát' })).toBeTruthy();
  });

  it('tells a non-player they cannot see the match (AC-20)', async () => {
    fake(async () => {
      throw new ApiRequestError({ code: 'ACCESS_DENIED', message: 'no' });
    });
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toContain('không có quyền');
    expect(screen.getByRole('link', { name: 'Quay lại Lịch sử' })).toBeTruthy();
  });
});
