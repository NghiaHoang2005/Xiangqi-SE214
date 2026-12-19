import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui';
import { ApiRequestError } from '../lib/errors';
import { setServicesForTests, type Services } from '../services';
import {
  createMemoryBus,
  createMemoryStorage,
  createMockServices,
  MOCK_AI_FAIL_NEXT_TURN_KEY,
  MOCK_REJECT_NEXT_MOVE_KEY,
  storeAIMatch,
  type MockEvent,
} from '../services/mock';
import { resetSessionForTests } from '../session/bootstrap';
import { useAccountStore } from '../stores/account';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';
import { MatchPage } from './MatchPage';

let sharedStorage = createMemoryStorage();
let bus = createMemoryBus<MockEvent>();

async function newGuest(): Promise<Services> {
  const services = createMockServices({
    latencyMs: 0,
    sessionStorage: createMemoryStorage(),
    sharedStorage,
    bus,
  });
  await services.session.bootstrap();
  return services;
}

async function startMatch() {
  const red = await newGuest();
  const black = await newGuest();
  const room = await red.room.createRoom({
    timeControl: { initialMinutes: 10, incrementSeconds: 5 },
    preferredSide: 'RED',
  });
  const { matchId } = await black.room.joinRoom({ roomId: room.roomId });
  return { red, black, matchId: matchId! };
}

async function startAiMatch(aiThinkMs: number) {
  const human = createMockServices({
    latencyMs: 0,
    aiThinkMs,
    sessionStorage: createMemoryStorage(),
    sharedStorage,
    bus,
  });
  const guest = await human.session.bootstrap();
  const matchId = crypto.randomUUID();
  await storeAIMatch(sharedStorage, {
    matchId,
    human: { guestId: guest.guestId, nickname: guest.nickname },
    humanSide: 'RED',
    difficulty: 'MEDIUM',
    timeControl: { initialMinutes: 10, incrementSeconds: 0 },
    at: Date.now(),
  });
  return { human, matchId };
}

async function actAs(services: Services) {
  setServicesForTests(services);
  useSessionStore.getState().setSession(await services.session.bootstrap());
}

// A data router's navigate() builds a fetch Request, whose AbortSignal jsdom rejects on Node.
function renderMatch(matchId: string, state?: unknown) {
  return render(
    <ToastProvider>
      <MemoryRouter
        initialEntries={[{ pathname: `/match/${matchId}`, state }]}
        future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
      >
        <Routes>
          <Route path="/" element={<h1>Trang chủ</h1>} />
          <Route path="/match/:matchId" element={<MatchPage />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

async function openAs(services: Services, matchId: string, state?: unknown) {
  await actAs(services);
  const view = renderMatch(matchId, state);
  await screen.findByRole('region', { name: /Bàn cờ tướng/ });
  return view;
}

const panels = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLElement>('.player-panel'),
];
const piece = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  sharedStorage = createMemoryStorage();
  bus = createMemoryBus<MockEvent>();
  useConnectionStore.getState().setStatus('connected');
});

afterEach(() => {
  cleanup();
  setServicesForTests(null);
  resetSessionForTests();
  useAccountStore.getState().setAccount(null);
  useConnectionStore.getState().setStatus('idle');
});

describe('MatchPage', () => {
  it('loads the match from JoinMatch with start-of-game values only', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);

    expect(screen.getByRole('heading', { level: 1, name: 'Bàn đấu' })).toBeTruthy();
    expect(screen.getByText(`#${matchId.slice(0, 8)}`)).toBeTruthy();
    expect(screen.getByText('Bạn')).toBeTruthy();
    expect(screen.getByText('Kỳ thủ Đen')).toBeTruthy();
    expect(screen.getAllByText('10:00')).toHaveLength(2);
    expect(screen.getByText('Đồng hồ: 10 phút + 5 giây mỗi nước')).toBeTruthy();
    expect(screen.getByText('0 nước đi')).toBeTruthy();
    expect(screen.getAllByText('Lượt của bạn').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: /(Đỏ|Đen).+tại cột/ })).toHaveLength(32);
    expect(container.textContent).not.toMatch(/Elo|Độ trễ|Fair Play|Xếp Hạng|Thắng \d+%/);
  });

  it('shows the board from the guest own side', async () => {
    const { black, matchId } = await startMatch();
    const { container } = await openAs(black, matchId);

    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-orientation'),
    ).toBe('BLACK');
    const [top, bottom] = panels(container);
    expect(bottom!.dataset.side).toBe('BLACK');
    expect(top!.dataset.active).toBe('true');
    expect(within(top!).getAllByText('Lượt đối thủ').length).toBeGreaterThan(0);
  });

  it('keeps "you" on your own side when the board is flipped', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);

    fireEvent.click(screen.getAllByRole('button', { name: /Đảo góc nhìn bàn cờ/ })[0]!);

    const [top, bottom] = panels(container);
    expect(top!.dataset.side).toBe('RED');
    expect(within(top!).getByText('(Kỳ thủ Đỏ)')).toBeTruthy();
    expect(within(bottom!).getByText('(Đối thủ)')).toBeTruthy();
    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-orientation'),
    ).toBe('BLACK');
  });

  it('selects only own pieces on own turn and shows Rules Engine moves (FR-08)', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const legalCount = () =>
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count');

    fireEvent.click(piece(/Tướng Đen tại cột 5, hàng 10/));
    expect(legalCount()).toBe('0');

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    expect(legalCount()).toBe('12');
    expect(piece(/Mã Đen tại cột 2, hàng 10, có thể ăn/)).toBeTruthy();

    fireEvent.click(piece(/Mã Đỏ tại cột 2, hàng 1/));
    expect(legalCount()).toBe('2');
  });

  it('never sends a move the Rules Engine rejects and shows no error for it (FR-08)', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const submitMove = vi.spyOn(red.match, 'submitMove');

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-3-4'));

    expect(submitMove).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Đang gửi nước đi…')).toBeNull();
    expect(piece(/Pháo Đỏ tại cột 2, hàng 3/)).toBeTruthy();
    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count'),
    ).toBe('0');
  });

  it('applies the accepted move, passes the turn and animates the last move', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    await screen.findByText('1 nước đi');
    expect(piece(/Pháo Đỏ tại cột 5, hàng 3/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Pháo Đỏ tại cột 2, hàng 3/ })).toBeNull();
    expect(panels(container)[0]!.dataset.active).toBe('true');
    expect(screen.getByText('10:05')).toBeTruthy();

    const arriving = container.querySelector<SVGGElement>('.board-piece-arrive');
    expect(arriving?.querySelector('[aria-label^="Pháo Đỏ tại cột 5, hàng 3"]')).not.toBeNull();
    expect(arriving?.style.getPropertyValue('--move-dx')).toBe('-117px');
    expect(screen.getByTestId('last-move-origin')).toBeTruthy();
    expect(screen.getByText('Pháo Đỏ đi từ cột 2, hàng 3 đến cột 5, hàng 3.')).toBeTruthy();

    // Off-turn after the move: own pieces can no longer be selected.
    fireEvent.click(piece(/Mã Đỏ tại cột 2, hàng 1/));
    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count'),
    ).toBe('0');
  });

  it('applies the opponent move broadcast to the other client (US-21)', async () => {
    const { red, black, matchId } = await startMatch();
    const { container } = await openAs(black, matchId);

    await act(() =>
      red.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 0,
        from: { file: 1, rank: 2 },
        to: { file: 4, rank: 2 },
      }),
    );

    expect(screen.getByText('1 nước đi')).toBeTruthy();
    expect(piece(/Pháo Đỏ tại cột 5, hàng 3/)).toBeTruthy();
    expect(container.querySelector('.board-piece-arrive')).not.toBeNull();
    expect(panels(container)[1]!.dataset.active).toBe('true');
  });

  it('shows captured pieces on the capturing side', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(piece(/Mã Đen tại cột 2, hàng 10, có thể ăn/));

    await screen.findByText('1 nước đi');
    expect(screen.getAllByRole('button', { name: /(Đỏ|Đen).+tại cột/ })).toHaveLength(31);
    const redPanel = panels(container).find((p) => p.dataset.side === 'RED')!;
    expect(within(redPanel).getAllByText('馬').length).toBeGreaterThan(0);
  });

  it('shows the move as pending, then rolls it back with a toast when rejected (US-22)', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    sharedStorage.setItem(MOCK_REJECT_NEXT_MOVE_KEY, 'MOVE_ILLEGAL');

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    expect(piece(/Pháo Đỏ tại cột 5, hàng 3/)).toBeTruthy();
    expect(screen.getByText('Đang gửi nước đi…')).toBeTruthy();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Nước đi không hợp lệ');
    expect(piece(/Pháo Đỏ tại cột 2, hàng 3/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Pháo Đỏ tại cột 5, hàng 3/ })).toBeNull();
    expect(screen.getByText('0 nước đi')).toBeTruthy();
    expect(screen.queryByText('Đang gửi nước đi…')).toBeNull();

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));
    await screen.findByText('1 nước đi');
    expect(piece(/Pháo Đỏ tại cột 5, hàng 3/)).toBeTruthy();
  });

  it.each([
    ['NOT_YOUR_TURN', 'Chưa đến lượt bạn'],
    ['STALE_STATE', 'Bàn cờ đã thay đổi'],
    ['GAME_FINISHED', 'Ván đấu đã kết thúc'],
  ])('explains a %s rejection in Vietnamese', async (code, message) => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    sharedStorage.setItem(MOCK_REJECT_NEXT_MOVE_KEY, code);

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    expect((await screen.findByRole('alert')).textContent).toContain(message);
    expect(piece(/Pháo Đỏ tại cột 2, hàng 3/)).toBeTruthy();
  });

  it('replaces the board with the newer snapshot on STALE_STATE', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    const submitMove = red.match.submitMove.bind(red.match);
    // Another tab of the same player moves first, so this move arrives at a stale version.
    vi.spyOn(red.match, 'submitMove').mockImplementationOnce(async (input) => {
      await submitMove({ ...input, from: { file: 1, rank: 0 }, to: { file: 2, rank: 2 } });
      throw new ApiRequestError({
        code: 'STALE_STATE',
        message: 'stale',
        details: { moveId: input.moveId, snapshot: await red.match.joinMatch(matchId) },
      });
    });

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    expect((await screen.findByRole('alert')).textContent).toContain('Bàn cờ đã thay đổi');
    expect(piece(/Pháo Đỏ tại cột 2, hàng 3/)).toBeTruthy();
    expect(piece(/Mã Đỏ tại cột 3, hàng 3/)).toBeTruthy();
    expect(screen.getByText('1 nước đi')).toBeTruthy();
  });

  it('keeps the move count when the STALE_STATE snapshot beats the broadcast', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    const submitMove = red.match.submitMove.bind(red.match);
    let heldBroadcast: MockEvent | undefined;
    vi.spyOn(red.match, 'submitMove').mockImplementationOnce(async (input) => {
      vi.spyOn(bus, 'publish').mockImplementationOnce((event) => (heldBroadcast = event));
      await submitMove({ ...input, from: { file: 1, rank: 0 }, to: { file: 2, rank: 2 } });
      throw new ApiRequestError({
        code: 'STALE_STATE',
        message: 'stale',
        details: { moveId: input.moveId, snapshot: await red.match.joinMatch(matchId) },
      });
    });

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    await screen.findByRole('alert');
    expect(piece(/Mã Đỏ tại cột 3, hàng 3/)).toBeTruthy();
    expect(screen.getByText('1 nước đi')).toBeTruthy();

    act(() => bus.publish(heldBroadcast!));
    expect(screen.getByText('1 nước đi')).toBeTruthy();
  });

  it('says it is checking again when the move gets no answer, as it may have been played', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    const submitMove = red.match.submitMove.bind(red.match);
    vi.spyOn(red.match, 'submitMove').mockImplementationOnce(async (input) => {
      await submitMove(input);
      throw new ApiRequestError({ code: 'TIMEOUT', message: 'no answer' });
    });

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    await screen.findByText('Mất kết nối, đang kiểm tra lại…');
    expect(screen.queryByText('Nước đi không được ghi nhận')).toBeNull();
    expect(piece(/Pháo Đỏ tại cột 5, hàng 3/)).toBeTruthy();
    expect(screen.getByText('1 nước đi')).toBeTruthy();
  });

  it('rolls back and resyncs when the move cannot reach the server', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    vi.spyOn(red.match, 'submitMove').mockRejectedValueOnce(
      new ApiRequestError({ code: 'NETWORK_ERROR', message: 'down' }),
    );
    const join = vi.spyOn(red.match, 'joinMatch');

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    expect((await screen.findByRole('alert')).textContent).toContain('Không gửi được nước đi');
    expect(piece(/Pháo Đỏ tại cột 2, hàng 3/)).toBeTruthy();
    await waitFor(() => expect(join).toHaveBeenCalled());
  });

  it('keeps the move count when a move is rejected mid-game', async () => {
    const { red, black, matchId } = await startMatch();
    await openAs(red, matchId);
    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));
    await screen.findByText('1 nước đi');
    await act(() =>
      black.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 1,
        from: { file: 1, rank: 7 },
        to: { file: 4, rank: 7 },
      }),
    );
    expect(screen.getByText('2 nước đi')).toBeTruthy();

    sharedStorage.setItem(MOCK_REJECT_NEXT_MOVE_KEY, 'MOVE_ILLEGAL');
    fireEvent.click(piece(/Mã Đỏ tại cột 2, hàng 1/));
    fireEvent.click(screen.getByTestId('square-2-2'));

    await waitFor(() => expect(screen.queryByText('Đang gửi nước đi…')).toBeNull());
    expect(piece(/Mã Đỏ tại cột 2, hàng 1/)).toBeTruthy();
    expect(screen.getByText('2 nước đi')).toBeTruthy();
  });

  it('applies a GameEnded that arrives before the JoinMatch Ack', async () => {
    const { red, matchId } = await startMatch();
    const snapshot = await red.match.joinMatch(matchId);
    let answerJoin: () => void = () => {};
    vi.spyOn(red.match, 'joinMatch').mockImplementation(
      () => new Promise((resolve) => (answerJoin = () => resolve(snapshot))),
    );
    await actAs(red);
    renderMatch(matchId);
    await waitFor(() => expect(red.match.joinMatch).toHaveBeenCalled());

    act(() =>
      bus.publish({
        type: 'GameEnded',
        payload: {
          matchId,
          version: snapshot.version + 1,
          winner: 'BLACK',
          endReason: 'TIMEOUT',
          clocks: { redMs: 0, blackMs: 600_000 },
          endedAt: new Date().toISOString(),
        },
      }),
    );
    act(() => answerJoin());

    expect(await screen.findByText('Ván đấu đã kết thúc')).toBeTruthy();
    const dialog = screen.getByRole('dialog', { name: 'Bạn đã thua' });
    expect(within(dialog).getByText('Bạn đã hết giờ.')).toBeTruthy();
  });

  it('shows the result of a match forfeited while offline and keeps the board read-only (US-29)', async () => {
    const { red, matchId } = await startMatch();
    const snapshot = await red.match.joinMatch(matchId);
    vi.spyOn(red.match, 'joinMatch').mockResolvedValue({
      ...snapshot,
      version: snapshot.version + 1,
      status: 'FINISHED',
      result: { winner: 'BLACK', endReason: 'DISCONNECT_FORFEIT' },
    });
    const { container } = await openAs(red, matchId);

    const dialog = screen.getByRole('dialog', { name: 'Bạn đã thua' });
    expect(
      within(dialog).getByText('Bạn mất kết nối quá thời hạn cho phép nên bị xử thua.'),
    ).toBeTruthy();
    expect(container.querySelector('.match-board-card')?.getAttribute('data-locked')).toBe('true');
  });

  it('blocks moves and retries until JoinMatch succeeds after a reconnect', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const legalCount = () =>
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count');
    const joinMatch = vi
      .spyOn(red.match, 'joinMatch')
      .mockRejectedValueOnce(new ApiRequestError({ code: 'TIMEOUT', message: 'No Ack' }));

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    act(() => useConnectionStore.getState().setStatus('connected'));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Chưa đồng bộ được ván đấu với máy chủ. Đang thử lại…',
    );
    expect(screen.getByRole('region', { name: /Bàn cờ tướng/ })).toBeTruthy();
    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    expect(legalCount()).toBe('0');

    await waitFor(() => expect(joinMatch).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    expect(legalCount()).not.toBe('0');
  });

  it('shows the result screen and locks the board when the match ends (US-25, FR-19)', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const submitMove = vi.spyOn(red.match, 'submitMove');
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() =>
      bus.publish({
        type: 'GameEnded',
        payload: {
          matchId,
          version: 1,
          winner: 'BLACK',
          endReason: 'TIMEOUT',
          clocks: { redMs: 0, blackMs: 600_000 },
          endedAt: new Date().toISOString(),
        },
      }),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Bạn đã thua' });
    expect(within(dialog).getByText('Bạn đã hết giờ.')).toBeTruthy();
    expect(container.querySelector('.match-board-card')?.getAttribute('data-locked')).toBe('true');

    // Locked: pieces are no longer buttons, so no piece can be selected or moved.
    fireEvent.click(screen.getByRole('button', { name: 'Xem bàn cờ' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /(Đỏ|Đen).+tại cột/ })).toBeNull();
    fireEvent.click(screen.getByTestId('square-4-2'));
    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count'),
    ).toBe('0');
    expect(submitMove).not.toHaveBeenCalled();
    for (const button of screen.getAllByRole('button', { name: 'Xem kết quả' })) {
      expect(button).toBeTruthy();
    }

    // The result can be opened again.
    fireEvent.click(screen.getAllByRole('button', { name: 'Xem kết quả' })[0]!);
    expect(screen.getByRole('dialog', { name: 'Bạn đã thua' })).toBeTruthy();
  });

  it('shows a draw result from a finished snapshot', async () => {
    const { red, matchId } = await startMatch();
    const base = await red.match.joinMatch(matchId);
    vi.spyOn(red.match, 'joinMatch').mockResolvedValueOnce({
      ...base,
      status: 'FINISHED',
      result: { winner: null, endReason: 'DRAW_AGREEMENT' },
    });

    await openAs(red, matchId);

    expect(screen.getByRole('dialog', { name: 'Ván đấu hòa' })).toBeTruthy();
    expect(screen.getAllByText('Hai bên đã thỏa thuận hòa.')).toHaveLength(2);
  });

  it('sends JoinMatch again after a reconnect', async () => {
    const { red, matchId } = await startMatch();
    const joinMatch = vi.spyOn(red.match, 'joinMatch');
    await openAs(red, matchId);
    expect(joinMatch).toHaveBeenCalledTimes(1);

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    act(() => useConnectionStore.getState().setStatus('connected'));

    await waitFor(() => expect(joinMatch).toHaveBeenCalledTimes(2));
  });

  it('catches up on moves missed while offline, asking only for plies after its own (US-29)', async () => {
    const { red, black, matchId } = await startMatch();
    const joinMatch = vi.spyOn(black.match, 'joinMatch');
    await openAs(black, matchId);
    expect(joinMatch).toHaveBeenLastCalledWith(matchId, undefined);

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    await red.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: { file: 1, rank: 2 },
      to: { file: 4, rank: 2 },
    });
    expect(screen.getByText('0 nước đi')).toBeTruthy();

    act(() => useConnectionStore.getState().setStatus('connected'));

    expect(await screen.findByText('1 nước đi')).toBeTruthy();
    expect(joinMatch).toHaveBeenLastCalledWith(matchId, 0);
    expect(piece(/Pháo Đỏ tại cột 5, hàng 3/)).toBeTruthy();

    await act(() =>
      black.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 1,
        from: { file: 1, rank: 7 },
        to: { file: 4, rank: 7 },
      }),
    );
    expect(screen.getByText('2 nước đi')).toBeTruthy();

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    act(() => useConnectionStore.getState().setStatus('connected'));

    await waitFor(() => expect(joinMatch).toHaveBeenLastCalledWith(matchId, 2));
    expect(screen.getByText('2 nước đi')).toBeTruthy();
  });

  it('does not let the guest move while the socket is reconnecting', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const legalCount = () =>
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count');

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    expect(legalCount()).toBe('0');

    act(() => useConnectionStore.getState().setStatus('connected'));
    await waitFor(() => {
      fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
      expect(legalCount()).not.toBe('0');
    });
  });

  it('replaces the board with the reason when the reconnect window has expired', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    vi.spyOn(red.match, 'joinMatch').mockRejectedValue(
      new ApiRequestError({ code: 'RECONNECT_DENIED', message: 'Reconnect window expired' }),
    );

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    act(() => useConnectionStore.getState().setStatus('connected'));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Đã quá thời gian kết nối lại, bạn không thể quay lại ván đấu này.',
    );
    expect(screen.queryByRole('region', { name: /Bàn cờ tướng/ })).toBeNull();
  });

  it('explains a match the guest has no seat in', async () => {
    const { matchId } = await startMatch();
    await actAs(await newGuest());
    renderMatch(matchId);

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Bạn không phải người chơi của ván đấu này.',
    );
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('explains an expired reconnect window without offering a retry', async () => {
    const { red, matchId } = await startMatch();
    vi.spyOn(red.match, 'joinMatch').mockRejectedValue(
      new ApiRequestError({ code: 'RECONNECT_DENIED', message: 'Reconnect window expired' }),
    );
    await actAs(red);
    renderMatch(matchId);

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Đã quá thời gian kết nối lại, bạn không thể quay lại ván đấu này.',
    );
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('reports the real socket state instead of a fixed "connected"', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);

    act(() => useConnectionStore.getState().setStatus('reconnecting'));

    expect(screen.getByRole('img', { name: 'Đang kết nối lại' })).toBeTruthy();
  });

  it('shows a banner while the own socket is reconnecting (FR-20)', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    expect(screen.queryByText('Mất kết nối máy chủ')).toBeNull();

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    expect(screen.getByText('Mất kết nối máy chủ')).toBeTruthy();

    act(() => useConnectionStore.getState().setStatus('connected'));
    expect(screen.queryByText('Mất kết nối máy chủ')).toBeNull();
  });

  it('shows the opponent reconnect deadline until the opponent is back (FR-20)', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    const disconnectedAt = new Date();
    const policyDeadline = new Date(disconnectedAt.getTime() + 600_000);

    act(() =>
      bus.publish({
        type: 'ConnectionState',
        payload: {
          matchId,
          side: 'BLACK',
          connectionState: 'RECONNECTING',
          disconnectedAt: disconnectedAt.toISOString(),
          policyDeadline: policyDeadline.toISOString(),
        },
      }),
    );
    expect(screen.getByText('Đối thủ mất kết nối')).toBeTruthy();
    expect(screen.getByText(/^Còn (10:00|09:5\d)$/)).toBeTruthy();

    act(() =>
      bus.publish({
        type: 'ConnectionState',
        payload: {
          matchId,
          side: 'BLACK',
          connectionState: 'CONNECTED',
          disconnectedAt: null,
          policyDeadline: null,
        },
      }),
    );
    expect(screen.queryByText('Đối thủ mất kết nối')).toBeNull();
    expect(await screen.findByText('Đối thủ đã kết nối lại')).toBeTruthy();
  });

  it('drops an opponent deadline missed while offline once the match is rejoined', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    const disconnectedAt = new Date();
    act(() =>
      bus.publish({
        type: 'ConnectionState',
        payload: {
          matchId,
          side: 'BLACK',
          connectionState: 'RECONNECTING',
          disconnectedAt: disconnectedAt.toISOString(),
          policyDeadline: new Date(disconnectedAt.getTime() + 600_000).toISOString(),
        },
      }),
    );
    expect(screen.getByText('Đối thủ mất kết nối')).toBeTruthy();

    act(() => useConnectionStore.getState().setStatus('reconnecting'));
    act(() => useConnectionStore.getState().setStatus('connected'));

    await waitFor(() => expect(screen.queryByText('Đối thủ mất kết nối')).toBeNull());
  });

  it('keeps the opponent deadline through a resync while still connected', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);
    const disconnectedAt = new Date();
    act(() =>
      bus.publish({
        type: 'ConnectionState',
        payload: {
          matchId,
          side: 'BLACK',
          connectionState: 'RECONNECTING',
          disconnectedAt: disconnectedAt.toISOString(),
          policyDeadline: new Date(disconnectedAt.getTime() + 600_000).toISOString(),
        },
      }),
    );
    vi.spyOn(red.match, 'submitMove').mockRejectedValueOnce(
      new ApiRequestError({ code: 'NETWORK_ERROR', message: 'down' }),
    );
    const join = vi.spyOn(red.match, 'joinMatch');

    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));

    await waitFor(() => expect(join).toHaveBeenCalled());
    await act(async () => {
      await join.mock.results[0]?.value;
    });
    expect(screen.getByText('Đối thủ mất kết nối')).toBeTruthy();
  });

  it('does not announce a reconnect for the own side', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);

    act(() =>
      bus.publish({
        type: 'ConnectionState',
        payload: {
          matchId,
          side: 'RED',
          connectionState: 'CONNECTED',
          disconnectedAt: null,
          policyDeadline: null,
        },
      }),
    );

    expect(screen.queryByText('Đối thủ đã kết nối lại')).toBeNull();
  });

  it('sends a draw offer and waits for the answer (US-27)', async () => {
    const { red, matchId } = await startMatch();
    const offerDraw = vi.spyOn(red.match, 'offerDraw');
    await openAs(red, matchId);

    fireEvent.click(screen.getAllByRole('button', { name: 'Cầu hòa' })[0]!);
    await screen.findByText('Đã gửi lời mời hòa');
    expect(offerDraw).toHaveBeenCalledTimes(1);
    // One open offer at a time (UC-09 E1).
    for (const button of screen.getAllByRole('button', { name: 'Đã mời hòa' })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('shows the opponent offer and ends the match as a draw on Đồng ý hòa', async () => {
    const { red, black, matchId } = await startMatch();
    await openAs(black, matchId);

    await act(async () => {
      await red.match.offerDraw(matchId, 0);
    });
    const dialog = await screen.findByRole('dialog', { name: 'Đối thủ đề nghị hòa' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đồng ý hòa' }));

    await screen.findByText('Ván đấu đã kết thúc');
    expect(screen.queryByRole('dialog', { name: 'Đối thủ đề nghị hòa' })).toBeNull();
    // Only the result screen of SCRUM-172 is left open.
    expect(screen.getByRole('dialog', { name: 'Ván đấu hòa' })).toBeTruthy();
    expect((await red.match.joinMatch(matchId)).result).toEqual({
      winner: null,
      endReason: 'DRAW_AGREEMENT',
    });
  });

  it('does not decline on a stray Esc or tap outside, and closes when a move voids the offer', async () => {
    const { red, black, matchId } = await startMatch();
    const answerDraw = vi.spyOn(black.match, 'answerDraw');
    await openAs(black, matchId);
    await act(async () => {
      await red.match.offerDraw(matchId, 0);
    });
    await screen.findByRole('dialog', { name: 'Đối thủ đề nghị hòa' });

    const backdrop = document.querySelector('.dialog-backdrop')!;
    fireEvent.keyDown(backdrop, { key: 'Escape' });
    fireEvent.click(backdrop);
    expect(answerDraw).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Đối thủ đề nghị hòa' })).toBeTruthy();

    // FR-17: the next committed move voids the offer.
    await act(async () => {
      await red.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 0,
        from: { file: 0, rank: 3 },
        to: { file: 0, rank: 4 },
      });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await screen.findByText('Lời mời hòa đã hết hiệu lực');
  });

  it('keeps the draw offer behind an open resign dialog', async () => {
    const { red, black, matchId } = await startMatch();
    await openAs(black, matchId);

    fireEvent.click(screen.getByRole('button', { name: 'Xin thua' }));
    await screen.findByRole('dialog', { name: 'Xác nhận đầu hàng' });
    await act(async () => {
      await red.match.offerDraw(matchId, 0);
    });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    await screen.findByRole('dialog', { name: 'Đối thủ đề nghị hòa' });
  });

  it('tells the offering player when the opponent declines', async () => {
    const { red, black, matchId } = await startMatch();
    await openAs(red, matchId);

    fireEvent.click(screen.getAllByRole('button', { name: 'Cầu hòa' })[0]!);
    await screen.findByText('Đã gửi lời mời hòa');
    const offer = (await red.match.joinMatch(matchId)).drawOffer!;
    await act(async () => {
      await black.match.answerDraw(matchId, offer.offerId, 'DECLINE');
    });

    await screen.findByText('Đối thủ đã từ chối lời mời hòa');
    expect(screen.getAllByRole('button', { name: 'Cầu hòa' })[0]!.hasAttribute('disabled')).toBe(
      false,
    );
  });

  it('asks before resigning and sends nothing on Hủy (US-26, 9.2)', async () => {
    const { red, matchId } = await startMatch();
    const resign = vi.spyOn(red.match, 'resign');
    await openAs(red, matchId);

    fireEvent.click(screen.getByRole('button', { name: 'Xin thua' }));
    const dialog = await screen.findByRole('dialog', { name: 'Xác nhận đầu hàng' });
    // Focus starts on Hủy so a stray Enter or Space does not resign.
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Hủy' }));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(resign).not.toHaveBeenCalled();
  });

  it('closes the resign dialog when the match ends another way', async () => {
    const { red, black, matchId } = await startMatch();
    await openAs(red, matchId);

    fireEvent.click(screen.getByRole('button', { name: 'Xin thua' }));
    await screen.findByRole('dialog', { name: 'Xác nhận đầu hàng' });
    await act(async () => {
      await black.match.resign({ matchId, version: 0 });
    });

    await screen.findByText('Ván đấu đã kết thúc');
    expect(screen.queryByRole('dialog', { name: 'Xác nhận đầu hàng' })).toBeNull();
    // Only the result screen of SCRUM-172 is left open.
    expect(screen.getByRole('dialog', { name: 'Bạn đã thắng!' })).toBeTruthy();
  });

  it('keeps the resign dialog open after STALE_STATE so the player confirms again (UC-10)', async () => {
    const { red, matchId } = await startMatch();
    const resign = vi
      .spyOn(red.match, 'resign')
      .mockRejectedValueOnce(new ApiRequestError({ code: 'STALE_STATE', message: 'stale' }));
    await openAs(red, matchId);

    fireEvent.click(screen.getAllByRole('button', { name: 'Đầu hàng' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Xác nhận đầu hàng' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đầu hàng' }));

    expect(await screen.findByText(/Đối thủ vừa đi một nước/)).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Xác nhận đầu hàng' })).toBeTruthy();
    expect(screen.queryByText('Ván đấu đã kết thúc')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Đầu hàng' }));
    await screen.findByText('Ván đấu đã kết thúc');
    expect(resign).toHaveBeenCalledTimes(2);
  });

  it('resigns after Đồng ý: the match ends and the board locks', async () => {
    const { red, black, matchId } = await startMatch();
    const ended: string[] = [];
    black.match.onGameEnded(matchId, (e) => ended.push(`${e.winner} ${e.endReason}`));
    await openAs(red, matchId);

    fireEvent.click(screen.getAllByRole('button', { name: 'Đầu hàng' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Xác nhận đầu hàng' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đầu hàng' }));

    await screen.findByText('Ván đấu đã kết thúc');
    expect(screen.queryByRole('dialog', { name: 'Xác nhận đầu hàng' })).toBeNull();
    // Only the result screen of SCRUM-172 is left open.
    expect(screen.getByRole('dialog', { name: 'Bạn đã thua' })).toBeTruthy();
    expect(ended).toEqual(['BLACK RESIGN']);
    for (const button of screen.getAllByRole('button', { name: /Đầu hàng|Xin thua/ })) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it('scales the board SVG instead of overflowing on narrow screens (NFR-04)', async () => {
    const { red, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);

    const svg = container.querySelector('.xiangqi-board-svg');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 360 400');
    expect(svg?.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet');
  });

  it('displays and clears the check banner, player badge, and checked General halo on CHECK moves (US-24, NFR-16)', async () => {
    const { red, black, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const turnBanner = () => container.querySelector<HTMLElement>('.turn-bar')!;

    // 1. RED Cannon 2 -> 5
    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));
    await screen.findByText('1 nước đi');

    // 2. BLACK Advisor moves into palace center (creates Cannon mount against Black General)
    await act(() =>
      black.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 1,
        from: { file: 3, rank: 9 },
        to: { file: 4, rank: 8 },
      }),
    );
    expect(screen.getByText('2 nước đi')).toBeTruthy();

    // 3. RED Cannon captures central Soldier -> puts BLACK in check
    fireEvent.click(piece(/Pháo Đỏ tại cột 5, hàng 3/));
    fireEvent.click(piece(/Tốt Đen tại cột 5, hàng 7, có thể ăn/));
    await screen.findByText('3 nước đi');

    expect(turnBanner().className).toContain('is-check');
    expect(within(turnBanner()).getByText('Chiếu!')).toBeTruthy();
    expect(within(turnBanner()).getByRole('status').textContent).toContain(
      'Lượt đi: Phe Đen (Đối thủ)',
    );
    const [topPanel] = panels(container);
    expect(within(topPanel!).getByText('Chiếu!')).toBeTruthy();
    expect(screen.getByText('Phe Đen đang bị chiếu')).toBeTruthy();
    expect(container.querySelector('.piece-check-halo')).not.toBeNull();
    expect(piece(/Tướng Đen tại cột 5, hàng 10, đang bị chiếu/)).toBeTruthy();

    // 4. BLACK Advisor moves back to resolve check
    await act(() =>
      black.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 3,
        from: { file: 4, rank: 8 },
        to: { file: 3, rank: 9 },
      }),
    );
    expect(screen.getByText('4 nước đi')).toBeTruthy();

    expect(turnBanner().className).not.toContain('is-check');
    expect(screen.queryByText('Chiếu!')).toBeNull();
    expect(screen.queryByText('Phe Đen đang bị chiếu')).toBeNull();
    expect(container.querySelector('.piece-check-halo')).toBeNull();
  });

  it('warns the local player when their own General is in check and clears once escaped (US-24, NFR-16)', async () => {
    const { red, black, matchId } = await startMatch();
    const { container } = await openAs(red, matchId);
    const turnBanner = () => container.querySelector<HTMLElement>('.turn-bar')!;

    // 1. RED moves Advisor to palace center (becomes Cannon mount)
    fireEvent.click(piece(/Sĩ Đỏ tại cột 4, hàng 1/));
    fireEvent.click(screen.getByTestId('square-4-1'));
    await screen.findByText('1 nước đi');

    // 2. BLACK Cannon 2 -> 5
    await act(() =>
      black.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 1,
        from: { file: 1, rank: 7 },
        to: { file: 4, rank: 7 },
      }),
    );
    expect(screen.getByText('2 nước đi')).toBeTruthy();

    // 3. RED Horse develops away from the center
    fireEvent.click(piece(/Mã Đỏ tại cột 2, hàng 1/));
    fireEvent.click(screen.getByTestId('square-2-2'));
    await screen.findByText('3 nước đi');

    // 4. BLACK Cannon captures RED Soldier -> puts RED in check
    await act(() =>
      black.match.submitMove({
        matchId,
        moveId: crypto.randomUUID(),
        version: 3,
        from: { file: 4, rank: 7 },
        to: { file: 4, rank: 3 },
      }),
    );
    expect(screen.getByText('4 nước đi')).toBeTruthy();

    expect(turnBanner().className).toContain('is-check');
    expect(within(turnBanner()).getByText('Chiếu!')).toBeTruthy();
    expect(within(turnBanner()).getByRole('status').textContent).toContain('Lượt đi: Phe Đỏ (Bạn)');
    const [, bottomPanel] = panels(container);
    expect(within(bottomPanel!).getByText('Chiếu!')).toBeTruthy();
    expect(screen.getByText('Phe Đỏ đang bị chiếu')).toBeTruthy();
    expect(piece(/Tướng Đỏ tại cột 5, hàng 1, đang bị chiếu/)).toBeTruthy();

    // 5. RED moves Advisor out of the check line to escape
    fireEvent.click(piece(/Sĩ Đỏ tại cột 5, hàng 2/));
    fireEvent.click(screen.getByTestId('square-3-0'));
    await screen.findByText('5 nước đi');

    expect(turnBanner().className).not.toContain('is-check');
    expect(screen.queryByText('Chiếu!')).toBeNull();
    expect(screen.queryByText('Phe Đỏ đang bị chiếu')).toBeNull();
    expect(container.querySelector('.piece-check-halo')).toBeNull();
  });

  it('shows checkmate banner when a snapshot/resync reports CHECKMATE (US-24)', async () => {
    const { red, matchId } = await startMatch();
    const base = await red.match.joinMatch(matchId);
    vi.spyOn(red.match, 'joinMatch').mockResolvedValueOnce({
      ...base,
      status: 'FINISHED',
      turn: 'BLACK',
      checkState: 'CHECKMATE',
      result: { winner: 'RED', endReason: 'CHECKMATE' },
    });

    const { container } = await openAs(red, matchId);
    const turnBanner = container.querySelector<HTMLElement>('.turn-bar')!;
    expect(turnBanner.className).toContain('is-check');
    expect(within(turnBanner).getByText('Chiếu bí!')).toBeTruthy();
    expect(within(turnBanner).getByRole('status').textContent).toContain('Đã kết thúc');
    expect(screen.getByText('Ván đấu đã kết thúc')).toBeTruthy();
  });
});

describe('MatchPage against the AI (US-34)', () => {
  const playCannonToCentre = () => {
    fireEvent.click(piece(/Pháo Đỏ tại cột 2, hàng 3/));
    fireEvent.click(screen.getByTestId('square-4-2'));
  };

  it('shows the AI as thinking until its move arrives, with the board waiting', async () => {
    const { human, matchId } = await startAiMatch(150);
    const { container } = await openAs(human, matchId);
    expect(screen.getByText('Máy (Vừa)')).toBeTruthy();

    playCannonToCentre();

    expect((await screen.findAllByText('Máy đang nghĩ…')).length).toBeGreaterThan(0);
    const aiPanel = screen.getByRole('region', { name: /Thông tin đối thủ: Máy \(Vừa\)/ });
    // Desktop and mobile badges; the sidebar status is hidden on narrow screens (NFR-04).
    expect(within(aiPanel).getAllByText(/Máy đang nghĩ…/)).toHaveLength(2);
    const card = container.querySelector('.match-board-card')!;
    expect(card.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(piece(/Mã Đỏ tại cột 2, hàng 1/));
    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-legal-count'),
    ).toBe('0');

    expect(await screen.findByText('2 nước đi', {}, { timeout: 2_000 })).toBeTruthy();
    expect(screen.queryAllByText(/Máy đang nghĩ…/)).toHaveLength(0);
    expect(within(aiPanel).queryAllByText(/Lượt đối thủ/)).toHaveLength(0);
    expect(card.getAttribute('aria-busy')).toBeNull();
  });

  it('shows the AI turn after a reload, from the snapshot alone', async () => {
    const { human, matchId } = await startAiMatch(1_000);
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: { file: 1, rank: 2 },
      to: { file: 4, rank: 2 },
    });

    await openAs(human, matchId);

    expect(screen.getAllByText('Máy đang nghĩ…').length).toBeGreaterThan(0);
  });

  it('offers a retry after AI_UNAVAILABLE, which asks the server to search again', async () => {
    const { human, matchId } = await startAiMatch(0);
    sharedStorage.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fail');
    await openAs(human, matchId);

    playCannonToCentre();

    const card = await screen.findByRole('alert');
    expect(within(card).getByText('Máy tạm thời chưa sẵn sàng')).toBeTruthy();
    expect(within(card).getByText('Máy chưa trả lời')).toBeTruthy();
    expect(screen.queryByText('Máy đang nghĩ…')).toBeNull();
    expect(screen.getByText('1 nước đi')).toBeTruthy();

    fireEvent.click(within(card).getByRole('button', { name: 'Thử lại ngay' }));

    expect(await screen.findByText('2 nước đi')).toBeTruthy();
    expect(screen.queryByText('Máy tạm thời chưa sẵn sàng')).toBeNull();
  });

  it('hides the AI error card when closed, without claiming the AI is thinking', async () => {
    const { human, matchId } = await startAiMatch(0);
    sharedStorage.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fail');
    await openAs(human, matchId);

    playCannonToCentre();
    const card = await screen.findByRole('alert');
    fireEvent.click(within(card).getByRole('button', { name: 'Đóng' }));

    expect(screen.queryByText('Máy tạm thời chưa sẵn sàng')).toBeNull();
    expect(screen.queryByText('Máy đang nghĩ…')).toBeNull();
    const aiPanel = screen.getByRole('region', { name: /Thông tin đối thủ: Máy \(Vừa\)/ });
    expect(within(aiPanel).getAllByText(/Máy chưa trả lời/).length).toBeGreaterThan(0);
  });

  it('offers no retry when the failure is not retryable', async () => {
    const { human, matchId } = await startAiMatch(0);
    sharedStorage.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fatal');
    await openAs(human, matchId);

    playCannonToCentre();

    const card = await screen.findByRole('alert');
    expect(within(card).getByText(/Máy không thể tiếp tục ván này/)).toBeTruthy();
    expect(within(card).getByText('Đã ngừng thử')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Thử lại ngay' })).toBeNull();
    expect(
      screen
        .getAllByRole('button', { name: /Đầu hàng|Xin thua/ })
        .some((b) => !b.hasAttribute('disabled')),
    ).toBe(true);
  });

  it('still shows the stopped AI after a reload, and the reload does not restart it', async () => {
    const { human, matchId } = await startAiMatch(0);
    sharedStorage.setItem(MOCK_AI_FAIL_NEXT_TURN_KEY, 'fatal');
    await human.match.submitMove({
      matchId,
      moveId: crypto.randomUUID(),
      version: 0,
      from: { file: 1, rank: 2 },
      to: { file: 4, rank: 2 },
    });
    await vi.waitFor(async () =>
      expect((await human.match.joinMatch(matchId)).ai?.stopped).toBe(true),
    );

    await openAs(human, matchId);

    const card = await screen.findByRole('alert');
    expect(within(card).getByText(/Máy không thể tiếp tục ván này/)).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Thử lại ngay' })).toBeNull();
    const aiPanel = screen.getByRole('region', { name: /Thông tin đối thủ: Máy \(Vừa\)/ });
    expect(within(aiPanel).getAllByText(/Máy đã ngừng/).length).toBeGreaterThan(0);
    expect(screen.queryByText('Máy đang nghĩ…')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText('1 nước đi')).toBeTruthy();
  });

  it('shows new Elo and ±delta on ranked match end and updates account store (US-43, SCRUM-215)', async () => {
    const { red, matchId } = await startMatch();
    useAccountStore.getState().setAccount({ accountId: 'acc-1', email: 'a@b.com', elo: 1200 });
    const base = await red.match.joinMatch(matchId);
    vi.spyOn(red.match, 'joinMatch').mockResolvedValueOnce({
      ...base,
      mode: 'PVP_RANKED',
      mySide: 'RED',
    });

    await openAs(red, matchId);

    act(() => {
      bus.publish({
        type: 'GameEnded',
        payload: {
          matchId,
          version: 1,
          winner: 'RED',
          endReason: 'RESIGN',
          clocks: { redMs: 600_000, blackMs: 600_000 },
          endedAt: new Date().toISOString(),
        },
      });
      bus.publish({
        type: 'RatingUpdated',
        payload: {
          matchId,
          players: {
            RED: { ratingBefore: 1200, ratingAfter: 1216, delta: 16 },
            BLACK: { ratingBefore: 1200, ratingAfter: 1184, delta: -16 },
          },
          settledAt: new Date().toISOString(),
        },
      });
    });

    const dialog = await screen.findByRole('dialog', { name: 'Bạn đã thắng!' });
    expect(within(dialog).getByLabelText('Thay đổi Elo')).toBeTruthy();
    expect(within(dialog).getByText('1216')).toBeTruthy();
    expect(within(dialog).getByText('+16 Elo')).toBeTruthy();
    expect(within(dialog).getByText('Từ 1200 → 1216 Elo')).toBeTruthy();
    expect(useAccountStore.getState().account?.elo).toBe(1216);

    fireEvent.click(screen.getByRole('button', { name: 'Xem bàn cờ' }));
    expect(screen.getByText(/Elo mới:/)).toBeTruthy();
  });

  it('takes the ranked seat from the JoinMatch Ack, not the opaque player keys (SCRUM-213)', async () => {
    const { black, matchId } = await startMatch();
    const base = await black.match.joinMatch(matchId);
    vi.spyOn(black.match, 'joinMatch').mockResolvedValue({
      ...base,
      mode: 'PVP_RANKED',
      mySide: 'BLACK',
      players: {
        RED: { guestId: `ranked:${matchId}:RED`, nickname: 'Cao thủ' },
        BLACK: { guestId: `ranked:${matchId}:BLACK`, nickname: 'Tôi' },
      },
    });

    const { container } = await openAs(black, matchId);

    expect(
      container.querySelector('.xiangqi-board-container')?.getAttribute('data-orientation'),
    ).toBe('BLACK');
    expect(screen.getByRole('region', { name: 'Thông tin của bạn: Tôi' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Thông tin đối thủ: Cao thủ' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Xin thua/ })).toBeTruthy();
  });

  it('announces the opponent from the lobby MatchFound on arrival (SCRUM-213)', async () => {
    const { black, matchId } = await startMatch();
    await openAs(black, matchId, {
      matchFound: {
        matchId,
        mySide: 'BLACK',
        opponent: { nickname: 'Cao thủ', elo: 1234 },
      },
    });

    expect(await screen.findByText('Đã tìm thấy đối thủ')).toBeTruthy();
    expect(screen.getByText('Bạn chơi Phe Đen. Đối thủ: Cao thủ (1234 Elo).')).toBeTruthy();
  });

  it('ignores a MatchFound navigation state for another match', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId, { matchFound: { matchId: 'other', mySide: 'BLACK' } });

    expect(screen.queryByText('Đã tìm thấy đối thủ')).toBeNull();
  });

  it('does not show Elo change on non-ranked PVP match end (FR-40)', async () => {
    const { red, matchId } = await startMatch();
    await openAs(red, matchId);

    act(() =>
      bus.publish({
        type: 'GameEnded',
        payload: {
          matchId,
          version: 1,
          winner: 'RED',
          endReason: 'RESIGN',
          clocks: { redMs: 600_000, blackMs: 600_000 },
          endedAt: new Date().toISOString(),
        },
      }),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Bạn đã thắng!' });
    expect(within(dialog).queryByLabelText('Thay đổi Elo')).toBeNull();
  });
});
