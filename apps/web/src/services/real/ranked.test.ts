import { beforeEach, describe, expect, it, vi } from 'vitest';
import { connectSocket, emitWithAck } from '../../lib/socket';
import { createRealServices } from './index';

vi.mock('../../lib/socket', () => ({
  connectSocket: vi.fn(),
  emitWithAck: vi.fn(),
  getSocket: vi.fn(),
}));
beforeEach(() => vi.clearAllMocks());
describe('ranked account cookie transport', () => {
  it('reconnects before emitting ranked commands, sharing concurrent handshakes', async () => {
    let connected!: (value: boolean) => void;
    vi.mocked(connectSocket).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          connected = resolve;
        }),
    );
    vi.mocked(emitWithAck).mockResolvedValue({
      ok: true,
      requestId: 'ranked_test',
      data: { ticketId: 'ticket', status: 'ACTIVE' },
    });
    const ranked = createRealServices().ranked;
    const first = ranked.joinQueue();
    const second = ranked.joinQueue();
    expect(connectSocket).toHaveBeenCalledTimes(1);
    expect(emitWithAck).not.toHaveBeenCalled();
    connected(true);
    await Promise.all([first, second]);
    expect(emitWithAck).toHaveBeenCalledWith('JoinRankedQueue', {});
    vi.mocked(connectSocket).mockResolvedValueOnce(true);
    await ranked.cancelQueue('ticket');
    expect(connectSocket).toHaveBeenCalledTimes(2);
    expect(emitWithAck).toHaveBeenLastCalledWith('CancelRankedQueue', { ticketId: 'ticket' });
  });
});
