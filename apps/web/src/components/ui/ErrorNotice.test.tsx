import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorNotice } from './ErrorNotice';

afterEach(cleanup);

describe('ErrorNotice (FR-25)', () => {
  it('shows the message as an alert with the next step and a way home', () => {
    const onAction = vi.fn();
    render(
      <ErrorNotice error={{ message: 'Phòng đã đủ.', action: 'newRoom' }} onAction={onAction} />,
    );

    expect(screen.getByRole('alert').textContent).toBe('Phòng đã đủ.');
    fireEvent.click(screen.getByRole('button', { name: 'Tạo phòng khác' }));
    fireEvent.click(screen.getByRole('button', { name: 'Về trang chủ' }));
    expect(onAction.mock.calls).toEqual([['newRoom'], ['home']]);
  });

  it('offers a retry for a `wait` error, since a full-page error does not recover by itself', () => {
    const onAction = vi.fn();
    render(<ErrorNotice error={{ message: 'Chờ.', action: 'wait' }} onAction={onAction} />);

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(onAction).toHaveBeenCalledWith('retry');
  });

  it('shows a single home button for a `home` error', () => {
    render(<ErrorNotice error={{ message: 'Hết.', action: 'home' }} onAction={vi.fn()} />);
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});
