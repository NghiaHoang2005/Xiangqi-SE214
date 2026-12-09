import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConnectionStore } from '../../stores/connection';
import { TurnStatusBar, type TurnStatusBarProps } from './TurnStatusBar';

afterEach(() => {
  cleanup();
  useConnectionStore.getState().setStatus('idle');
});

function renderTurnBar(props: Partial<TurnStatusBarProps> = {}) {
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <TurnStatusBar matchCode="12345678" currentTurn="RED" {...props} />
    </MemoryRouter>,
  );
}

describe('TurnStatusBar', () => {
  it('renders current turn side and viewer turn context cleanly', () => {
    const { container, rerender } = renderTurnBar({
      currentTurn: 'RED',
      isSelfTurn: true,
    });

    const pill = screen.getByRole('status');
    expect(pill.textContent).toContain('Đang diễn ra');
    expect(pill.textContent).toContain('Lượt đi: Phe Đỏ (Bạn)');
    expect(pill.getAttribute('data-check')).toBe('none');
    expect(container.querySelector('.turn-bar.is-check')).toBeNull();

    rerender(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <TurnStatusBar matchCode="12345678" currentTurn="BLACK" isSelfTurn={false} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status').textContent).toContain('Lượt đi: Phe Đen (Đối thủ)');
    expect(container.querySelector('.turn-status-pill.is-black')).not.toBeNull();
  });

  it('announces check with explicit "Chiếu!" text and icon, not colour alone (US-24, NFR-16)', () => {
    const { container, rerender } = renderTurnBar({
      currentTurn: 'BLACK',
      isSelfTurn: false,
      checkState: 'CHECK',
    });

    expect(container.querySelector('.turn-bar.is-check')).not.toBeNull();
    const pill = screen.getByRole('status');
    expect(pill.className).toContain('is-check');
    expect(pill.getAttribute('data-check')).toBe('check');
    expect(screen.getByText('Chiếu!')).toBeTruthy();
    expect(pill.textContent).toContain('Lượt đi: Phe Đen (Đối thủ)');
    expect(container.querySelector('.turn-check-icon')?.textContent).toBe('!');

    rerender(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <TurnStatusBar
          matchCode="12345678"
          currentTurn="BLACK"
          isSelfTurn={false}
          checkState="NONE"
        />
      </MemoryRouter>,
    );

    expect(container.querySelector('.turn-bar.is-check')).toBeNull();
    expect(screen.queryByText('Chiếu!')).toBeNull();
    expect(screen.getByRole('status').getAttribute('data-check')).toBe('none');
  });

  it('renders checkmate and finished states clearly without claiming active turn', () => {
    const { container, rerender } = renderTurnBar({
      currentTurn: 'RED',
      isLive: false,
      checkState: 'CHECKMATE',
    });

    const pill = screen.getByRole('status');
    expect(container.querySelector('.turn-bar.is-check')).not.toBeNull();
    expect(pill.className).toContain('is-checkmate');
    expect(screen.getByText('Chiếu bí!')).toBeTruthy();
    expect(pill.textContent).toContain('Đã kết thúc');
    expect(pill.textContent).not.toContain('Lượt đi:');

    rerender(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <TurnStatusBar matchCode="12345678" currentTurn="RED" isLive={false} checkState="NONE" />
      </MemoryRouter>,
    );

    expect(container.querySelector('.turn-bar.is-check')).toBeNull();
    expect(screen.getByRole('status').className).toContain('is-finished');
    expect(screen.getByText('Đã kết thúc')).toBeTruthy();
    expect(screen.queryByText('Chiếu bí!')).toBeNull();
  });

  it('calls onFlipBoard and exposes connection text for mobile status indicator', () => {
    useConnectionStore.getState().setStatus('connected');
    const onFlipBoard = vi.fn();
    renderTurnBar({ onFlipBoard });

    fireEvent.click(screen.getByRole('button', { name: 'Đảo góc nhìn bàn cờ' }));
    expect(onFlipBoard).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('img', { name: 'Đã kết nối' })).toBeTruthy();
  });
});
