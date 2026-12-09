import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { ToastProvider, useToast } from '../ui';
import { ConnectionBanner } from './ConnectionBanner';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const noop = () => {};

function ToastOnMount() {
  const { show } = useToast();
  useEffect(() => {
    show({
      variant: 'error',
      title: 'Nước đi không được ghi nhận',
      message: 'Hoàn tác',
      duration: 0,
    });
  }, [show]);
  return null;
}

describe('ConnectionBanner', () => {
  it('joins the toast dock below the toasts instead of floating over them', () => {
    render(
      <ToastProvider>
        <ToastOnMount />
        <ConnectionBanner status="reconnecting" opponentDeadline={null} onReconnect={noop} />
      </ToastProvider>,
    );

    const dock = document.querySelector('.corner-dock');
    const toasts = dock?.querySelector('.toast-region');
    const cards = dock?.querySelector('.corner-dock-pinned .match-conn-stack');
    expect(toasts?.textContent).toMatch(/Nước đi không được ghi nhận/);
    expect(cards?.textContent).toMatch(/Mất kết nối máy chủ/);
    // One flex column: toasts first, then the pinned cards closest to the corner.
    expect(toasts!.compareDocumentPosition(cards!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll('.match-conn-stack')).toHaveLength(1);
  });

  it('keeps an empty live region while everyone is connected', () => {
    render(<ConnectionBanner status="connected" opponentDeadline={null} onReconnect={noop} />);

    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('shows the Figma E2 card while reconnecting, with retry and the grace period', () => {
    const onReconnect = vi.fn();
    render(
      <ConnectionBanner status="reconnecting" opponentDeadline={null} onReconnect={onReconnect} />,
    );

    expect(screen.getByRole('heading', { name: 'Mất kết nối máy chủ' })).toBeTruthy();
    expect(screen.getByText('Đang kết nối lại')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/10 phút/);

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại ngay' }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it('says automatic retries stopped once the socket gave up', () => {
    render(<ConnectionBanner status="disconnected" opponentDeadline={null} onReconnect={noop} />);

    expect(screen.getByText('Đã ngừng tự kết nối')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại ngay' })).toBeTruthy();
  });

  it('closes a card until its state changes', () => {
    const { rerender } = render(
      <ConnectionBanner status="reconnecting" opponentDeadline={null} onReconnect={noop} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }));
    expect(screen.queryByText('Mất kết nối máy chủ')).toBeNull();

    rerender(<ConnectionBanner status="disconnected" opponentDeadline={null} onReconnect={noop} />);
    expect(screen.getByText('Mất kết nối máy chủ')).toBeTruthy();
  });

  it('treats connecting as a loss only right after one, not during a session renewal', () => {
    const { rerender } = render(
      <ConnectionBanner status="connected" opponentDeadline={null} onReconnect={noop} />,
    );
    rerender(<ConnectionBanner status="connecting" opponentDeadline={null} onReconnect={noop} />);
    expect(screen.queryByText('Mất kết nối máy chủ')).toBeNull();

    rerender(<ConnectionBanner status="reconnecting" opponentDeadline={null} onReconnect={noop} />);
    rerender(<ConnectionBanner status="connecting" opponentDeadline={null} onReconnect={noop} />);
    expect(screen.getByText('Mất kết nối máy chủ')).toBeTruthy();
  });

  it('counts down to the opponent policy deadline without announcing every second', () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-12-07T08:00:00.000Z');
    vi.setSystemTime(start);
    const deadline = new Date(start + 90_000).toISOString();
    render(<ConnectionBanner status="connected" opponentDeadline={deadline} onReconnect={noop} />);

    expect(screen.getByRole('heading', { name: 'Đối thủ mất kết nối' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại ngay' })).toBeNull();
    const countdown = screen.getByText('Còn 01:30');
    expect(countdown.getAttribute('aria-hidden')).toBe('true');

    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.getByText('Còn 01:00')).toBeTruthy();

    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.queryByText(/^Còn/)).toBeNull();
    expect(screen.getByText(/hết thời gian kết nối lại/)).toBeTruthy();
  });
});
