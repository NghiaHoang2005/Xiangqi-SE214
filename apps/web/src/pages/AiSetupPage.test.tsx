import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../lib/errors';
import { setServicesForTests, type Services } from '../services';
import { createMemoryStorage, createMockServices, MOCK_AI_UNAVAILABLE_KEY } from '../services/mock';
import { MOCK_MATCHES_KEY } from '../services/mock/match';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';
import { AiSetupPage } from './AiSetupPage';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

let services: Services;
let sharedStorage: ReturnType<typeof createMemoryStorage>;

beforeEach(async () => {
  sharedStorage = createMemoryStorage();
  services = createMockServices({
    latencyMs: 0,
    sessionStorage: createMemoryStorage(),
    sharedStorage,
  });
  setServicesForTests(services);
  useSessionStore.getState().setSession(await services.session.bootstrap());
  useConnectionStore.getState().setStatus('connected');
});

afterEach(() => {
  cleanup();
  mockNavigate.mockReset();
  setServicesForTests(null);
  useSessionStore.setState({ status: 'idle', session: null, error: null });
  useConnectionStore.getState().setStatus('idle');
});

function renderPage() {
  const router = createMemoryRouter([{ path: '/play/ai', element: <AiSetupPage /> }], {
    initialEntries: ['/play/ai'],
  });
  render(<RouterProvider router={router} future={{ v7_startTransition: true }} />);
}

describe('AiSetupPage', () => {
  it('offers difficulty, six clock presets, and three sides with defaults selected', () => {
    renderPage();

    const difficulties = screen
      .getAllByRole('radio')
      .filter((r) => r.getAttribute('name') === 'difficulty');
    expect(difficulties.map((r) => (r as HTMLInputElement).value)).toEqual([
      'EASY',
      'MEDIUM',
      'HARD',
    ]);
    expect((screen.getByRole('radio', { name: /^Dễ/ }) as HTMLInputElement).checked).toBe(true);

    const clocks = screen.getAllByRole('radio').filter((r) => r.getAttribute('name') === 'clock');
    expect(clocks.map((r) => (r as HTMLInputElement).value)).toEqual([
      '5+0',
      '5+5',
      '10+0',
      '10+5',
      '15+0',
      '15+5',
    ]);
    expect(
      (screen.getByRole('radio', { name: /10 phút \| \+5s/ }) as HTMLInputElement).checked,
    ).toBe(true);

    expect((screen.getByRole('radio', { name: /^Đỏ/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('radio', { name: /^Đen/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^Ngẫu nhiên/ })).toBeTruthy();
  });

  it('updates the clock hint when another preset is chosen', () => {
    renderPage();
    expect(screen.getByText(/10 phút suy nghĩ chính, cộng thêm 5 giây/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /^5 phút \| \+0s/ }));
    expect(
      screen.getByText(/Mỗi bên có 5 phút suy nghĩ chính, không cộng thêm thời gian/),
    ).toBeTruthy();
  });

  it('creates a PVE match with chosen config and navigates to /match/:matchId', async () => {
    const createAI = vi.spyOn(services.match, 'createAIMatch');
    renderPage();

    fireEvent.click(screen.getByRole('radio', { name: /^Vừa/ }));
    fireEvent.click(screen.getByRole('radio', { name: /15 phút \| \+5s/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^Đen/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu chơi' }));

    await waitFor(() => expect(mockNavigate).toHaveBeenCalledOnce());
    expect(createAI).toHaveBeenCalledWith({
      timeControl: { initialMinutes: 15, incrementSeconds: 5 },
      preferredSide: 'BLACK',
      difficulty: 'MEDIUM',
    });

    const created = await createAI.mock.results[0]!.value;
    expect(created.mode).toBe('PVE');
    // Human chose BLACK, so AI RED committed the opening move before opening the human turn.
    expect(created.turn).toBe('BLACK');
    expect(created.ply).toBe(1);
    expect(mockNavigate).toHaveBeenCalledWith(`/match/${created.matchId}`);
  });

  it('shows AI_UNAVAILABLE without creating an orphan match (E2)', async () => {
    sharedStorage.setItem(MOCK_AI_UNAVAILABLE_KEY, '1');
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu chơi' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Máy tạm thời chưa sẵn sàng');
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(sharedStorage.getItem(MOCK_MATCHES_KEY)).toBeNull();
  });

  it('lists valid options when the server rejects the config (VALIDATION_FAILED)', async () => {
    vi.spyOn(services.match, 'createAIMatch').mockRejectedValue(
      new ApiRequestError({ code: 'VALIDATION_FAILED', message: 'bad' }),
    );
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu chơi' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Dễ, Vừa, Khó');
    expect(alert.textContent).toContain('5+0, 5+5, 10+0, 10+5, 15+0, 15+5');
    expect(alert.textContent).toContain('Đỏ, Đen, Ngẫu nhiên');
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('disables submit until session and socket are connected and navigates home on back', () => {
    useConnectionStore.getState().setStatus('reconnecting');
    renderPage();

    expect(
      (screen.getByRole('button', { name: 'Bắt đầu chơi' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText('Đang kết nối đến máy chủ…')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Về trang chủ/ }));
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });
});
