import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../lib/errors';
import { setServicesForTests, type Services } from '../services';
import {
  createMemoryBus,
  createMemoryStorage,
  createMockServices,
  type MockEvent,
} from '../services/mock';
import { MOCK_MATCHES_KEY } from '../services/mock/match';
import { useAccountStore } from '../stores/account';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';
import { RankedPage } from './RankedPage';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

let services: Services;
let sharedStorage: ReturnType<typeof createMemoryStorage>;
let bus: ReturnType<typeof createMemoryBus<MockEvent>>;

beforeEach(async () => {
  sharedStorage = createMemoryStorage();
  bus = createMemoryBus<MockEvent>();
  services = createMockServices({
    latencyMs: 0,
    sessionStorage: createMemoryStorage(),
    sharedStorage,
    bus,
  });
  setServicesForTests(services);
  useSessionStore.getState().setSession(await services.session.bootstrap());
  useConnectionStore.getState().setStatus('connected');
  useAccountStore.getState().setAccount({
    accountId: 'acc-1',
    email: 'kythu@example.com',
    elo: 1200,
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  mockNavigate.mockReset();
  setServicesForTests(null);
  useAccountStore.getState().setAccount(null);
  useSessionStore.setState({ status: 'idle', session: null, error: null });
  useConnectionStore.getState().setStatus('idle');
});

function renderPage() {
  const router = createMemoryRouter([{ path: '/ranked', element: <RankedPage /> }], {
    initialEntries: ['/ranked'],
  });
  return render(<RouterProvider router={router} future={{ v7_startTransition: true }} />);
}

describe('RankedPage', () => {
  it('requires sign-in when playing as guest and hides the queue button', () => {
    useAccountStore.getState().setAccount(null);
    renderPage();

    expect(screen.getByRole('heading', { level: 1, name: 'Đấu xếp hạng' })).toBeTruthy();
    expect(screen.getByText(/chỉ dành cho tài khoản đã đăng nhập/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tìm trận' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect(mockNavigate).toHaveBeenCalledWith('/login');
  });

  it('shows current Elo, 10+5 clock, and widens the Elo window while waiting (US-41)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T08:00:00.000Z'));

    renderPage();
    expect(screen.getByText('kythu@example.com')).toBeTruthy();
    expect(screen.getByText('1200 Elo')).toBeTruthy();
    expect(screen.getByText('10 phút + 5s')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Tìm trận' }));
    });

    expect(screen.getByText('Đang tìm đối thủ…')).toBeTruthy();
    expect(screen.getByLabelText('Thời gian đã chờ').textContent).toBe('00:00');
    expect(screen.getByRole('status').textContent).toContain('±200 Elo (1000 – 1400)');

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByLabelText('Thời gian đã chờ').textContent).toBe('00:10');
    expect(screen.getByRole('status').textContent).toContain('±250 Elo (950 – 1450)');

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByLabelText('Thời gian đã chờ').textContent).toBe('00:40');
    expect(screen.getByRole('status').textContent).toContain('±400 Elo (800 – 1600)');
  });

  it('cancels the queue ticket without creating a match (A2)', async () => {
    const cancelSpy = vi.spyOn(services.ranked, 'cancelQueue');
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Tìm trận' }));
    await screen.findByText('Đang tìm đối thủ…');

    fireEvent.click(screen.getByRole('button', { name: 'Hủy tìm trận' }));

    await screen.findByRole('button', { name: 'Tìm trận' });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(sharedStorage.getItem(MOCK_MATCHES_KEY)).toBeNull();
  });

  it('navigates to /match/:matchId when MatchFound is emitted', async () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Tìm trận' }));
    await screen.findByText('Đang tìm đối thủ…');

    act(() => {
      bus.publish({
        type: 'MatchFound',
        accountId: 'acc-1',
        payload: { matchId: 'ranked-match-1', mySide: 'RED' },
      });
    });

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith('/match/ranked-match-1', {
        state: { matchFound: { matchId: 'ranked-match-1', mySide: 'RED' } },
      }),
    );
  });

  it('explains QUEUE_ALREADY_ACTIVE and lets the player cancel the active ticket', async () => {
    vi.spyOn(services.ranked, 'joinQueue').mockRejectedValueOnce(
      new ApiRequestError({ code: 'QUEUE_ALREADY_ACTIVE', message: 'active' }),
    );
    const cancelSpy = vi.spyOn(services.ranked, 'cancelQueue').mockResolvedValueOnce({
      ticketId: 't-1',
      status: 'CANCELLED',
    });

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Tìm trận' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Bạn đang ở trong hàng đợi xếp hạng.');

    fireEvent.click(screen.getByRole('button', { name: 'Hủy vé đang chờ' }));
    await waitFor(() => expect(cancelSpy).toHaveBeenCalledOnce());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('disables search while offline and navigates home on back button', () => {
    useConnectionStore.getState().setStatus('reconnecting');
    renderPage();

    expect((screen.getByRole('button', { name: 'Tìm trận' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText('Đang kết nối đến máy chủ…')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Về trang chủ/ }));
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });
});
