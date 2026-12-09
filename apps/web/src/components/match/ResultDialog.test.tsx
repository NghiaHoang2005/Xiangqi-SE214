import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResultDialog } from './ResultDialog';

afterEach(cleanup);

describe('ResultDialog', () => {
  it('shows the outcome and the reason as text, with a way home (UC-13, FR-19)', () => {
    const onHome = vi.fn();
    const onClose = vi.fn();
    render(
      <ResultDialog
        open
        result={{ winner: 'RED', endReason: 'RESIGN' }}
        mySide="RED"
        onClose={onClose}
        onHome={onHome}
      />,
    );

    expect(screen.getByRole('dialog', { name: 'Bạn đã thắng!' })).toBeTruthy();
    expect(screen.getByText('Đối thủ đã đầu hàng.')).toBeTruthy();
    expect(screen.getByText('Thắng')).toBeTruthy();
    expect(screen.getByText(/Bàn cờ đã khóa/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Về trang chủ' }));
    expect(onHome).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Xem bàn cờ' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('words a loss and a draw differently', () => {
    const { rerender } = render(
      <ResultDialog
        open
        result={{ winner: 'BLACK', endReason: 'TIMEOUT' }}
        mySide="RED"
        onClose={vi.fn()}
        onHome={vi.fn()}
      />,
    );
    expect(screen.getByRole('dialog', { name: 'Bạn đã thua' })).toBeTruthy();
    expect(screen.getByText('Bạn đã hết giờ.')).toBeTruthy();
    expect(screen.getByText('Thua')).toBeTruthy();

    rerender(
      <ResultDialog
        open
        result={{ winner: null, endReason: 'DRAW_AGREEMENT' }}
        mySide="RED"
        onClose={vi.fn()}
        onHome={vi.fn()}
      />,
    );
    expect(screen.getByRole('dialog', { name: 'Ván đấu hòa' })).toBeTruthy();
    expect(screen.getByText('Hòa')).toBeTruthy();
  });

  it('renders nothing while closed', () => {
    render(
      <ResultDialog
        open={false}
        result={{ winner: 'RED', endReason: 'CHECKMATE' }}
        mySide="RED"
        onClose={vi.fn()}
        onHome={vi.fn()}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
