import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PASSWORD_RESET_TOKEN_TTL_MINUTES } from '@xiangqi/shared';
import { setAccountServiceForTests, type AccountService } from '../../services/account';
import { createMockAccountService } from '../../services/mock/account';
import { createMemoryStorage } from '../../services/mock/util';
import { useAccountStore } from '../../stores/account';
import { ResetPasswordPage } from './ResetPasswordPage';

const OLD_PASSWORD = 'old-password-12345';
const NEW_PASSWORD = 'new-password-12345';

function LoginProbe() {
  const location = useLocation();
  return <p data-testid="login">{JSON.stringify(location.state)}</p>;
}

function renderPage(initialPath: string, service: AccountService) {
  setAccountServiceForTests(service);
  return render(
    <MemoryRouter
      initialEntries={[initialPath]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Routes>
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  setAccountServiceForTests(null);
  useAccountStore.setState({ account: null });
});

describe('ResetPasswordPage (US-40 / SCRUM-207)', () => {
  it('shows forgot-password request form without token and answers generically (UC-17 A1)', async () => {
    const service = createMockAccountService({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
    });
    renderPage('/reset-password', service);

    fireEvent.change(screen.getByLabelText(/^Địa chỉ Email/), {
      target: { value: 'nobody@example.com' },
    });
    fireEvent.submit(screen.getByRole('form', { name: 'Yêu cầu đặt lại mật khẩu' }));

    expect((await screen.findByRole('status')).textContent).toContain('Nếu email này đã đăng ký');
  });

  it('validates new password policy before calling server and resets password with valid token (AC-24)', async () => {
    let token = '';
    const storage = createMemoryStorage();
    const session = createMemoryStorage();
    const service = createMockAccountService({
      storage,
      sessionStorage: session,
      latencyMs: 0,
      onResetToken: (_email, issued) => {
        token = issued;
      },
    });
    await service.register({ email: 'kythu@example.com', password: OLD_PASSWORD });
    const loggedIn = await service.login({
      email: 'kythu@example.com',
      password: OLD_PASSWORD,
      remember: true,
    });
    useAccountStore.setState({ account: loggedIn });
    await service.requestPasswordReset({ email: 'kythu@example.com' });

    const confirmSpy = vi.spyOn(service, 'confirmPasswordReset');
    renderPage(`/reset-password?token=${encodeURIComponent(token)}`, service);

    fireEvent.change(screen.getByLabelText(/^Mật khẩu mới/), { target: { value: 'short' } });
    fireEvent.change(screen.getByLabelText(/^Nhập lại mật khẩu mới/), {
      target: { value: 'other' },
    });
    fireEvent.submit(screen.getByRole('form', { name: 'Đặt lại mật khẩu' }));
    expect(screen.getByText('Mật khẩu mới cần ít nhất 12 ký tự.')).toBeTruthy();
    expect(screen.getByText('Mật khẩu nhập lại chưa khớp.')).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/^Mật khẩu mới/), { target: { value: NEW_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/^Nhập lại mật khẩu mới/), {
      target: { value: NEW_PASSWORD },
    });
    fireEvent.submit(screen.getByRole('form', { name: 'Đặt lại mật khẩu' }));

    const loginProbe = await screen.findByTestId('login');
    expect(JSON.parse(loginProbe.textContent!)).toEqual({ passwordReset: true });
    expect(useAccountStore.getState().account).toBeNull();
    expect(await service.me()).toBeNull();
  });

  it('shows expired-link message and allows switching to request a new link (UC-17 A2)', async () => {
    let token = '';
    let now = Date.parse('2026-12-10T10:00:00Z');
    const service = createMockAccountService({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
      now: () => now,
      onResetToken: (_email, issued) => {
        token = issued;
      },
    });
    await service.register({ email: 'kythu@example.com', password: OLD_PASSWORD });
    await service.requestPasswordReset({ email: 'kythu@example.com' });
    now += PASSWORD_RESET_TOKEN_TTL_MINUTES * 60_000 + 1000;

    renderPage(`/reset-password?token=${encodeURIComponent(token)}`, service);
    fireEvent.change(screen.getByLabelText(/^Mật khẩu mới/), { target: { value: NEW_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/^Nhập lại mật khẩu mới/), {
      target: { value: NEW_PASSWORD },
    });
    fireEvent.submit(screen.getByRole('form', { name: 'Đặt lại mật khẩu' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('đã hết hạn');

    fireEvent.click(screen.getByRole('button', { name: /Yêu cầu liên kết khôi phục mới/ }));
    expect(screen.getByRole('form', { name: 'Yêu cầu đặt lại mật khẩu' })).toBeTruthy();
  });

  it('shows invalid-link error without changing password (UC-17 E1)', async () => {
    const service = createMockAccountService({
      storage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      latencyMs: 0,
    });
    renderPage('/reset-password?token=invalid-token', service);
    fireEvent.change(screen.getByLabelText(/^Mật khẩu mới/), { target: { value: NEW_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/^Nhập lại mật khẩu mới/), {
      target: { value: NEW_PASSWORD },
    });
    fireEvent.submit(screen.getByRole('form', { name: 'Đặt lại mật khẩu' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('không hợp lệ');
  });
});
