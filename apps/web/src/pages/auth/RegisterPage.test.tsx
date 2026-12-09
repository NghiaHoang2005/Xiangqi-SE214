import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountView } from '@xiangqi/shared';
import { ApiRequestError } from '../../lib/errors';
import { setAccountServiceForTests, type AccountService } from '../../services/account';
import { createMockAccountService } from '../../services/mock/account';
import { createMemoryStorage } from '../../services/mock/util';
import { RegisterPage } from './RegisterPage';

const PASSWORD = 'mat-khau-du-dai';

function LoginProbe() {
  const location = useLocation();
  return <p data-testid="login">{JSON.stringify(location.state)}</p>;
}

function renderPage(service: AccountService) {
  setAccountServiceForTests(service);
  return render(
    <MemoryRouter
      initialEntries={['/register']}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Routes>
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const fill = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Tạo tài khoản kỳ thủ' }));

afterEach(() => {
  cleanup();
  setAccountServiceForTests(null);
});

describe('RegisterPage (US-38)', () => {
  it('checks email, 12-character password and the repeat before calling the server', async () => {
    const service = createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0 });
    const register = vi.spyOn(service, 'register');
    renderPage(service);
    fill(/^Địa chỉ Email/, 'khong-phai-email');
    fill(/^Mật khẩu/, '12345678901');
    fill(/^Nhập lại mật khẩu/, 'khac');
    submit();

    expect(screen.getByText(/Email chưa đúng định dạng/)).toBeTruthy();
    expect(screen.getByText('Mật khẩu cần ít nhất 12 ký tự.')).toBeTruthy();
    expect(screen.getByText('Mật khẩu nhập lại chưa khớp.')).toBeTruthy();
    expect(screen.getByLabelText(/^Địa chỉ Email/).getAttribute('aria-invalid')).toBe('true');
    expect(register).not.toHaveBeenCalled();

    // Errors clear as the player fixes each field.
    fill(/^Mật khẩu/, PASSWORD);
    expect(screen.queryByText('Mật khẩu cần ít nhất 12 ký tự.')).toBeNull();
  });

  it('creates the account and opens login with the email filled in', async () => {
    const service = createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0 });
    renderPage(service);
    fill(/^Địa chỉ Email/, ' Ky.Thu@Gmail.com ');
    fill(/^Mật khẩu/, PASSWORD);
    fill(/^Nhập lại mật khẩu/, PASSWORD);
    submit();
    expect(JSON.parse((await screen.findByTestId('login')).textContent!)).toEqual({
      email: 'ky.thu@gmail.com',
      registered: true,
    });
  });

  it('says when the email is taken, until the email changes', async () => {
    const service = createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0 });
    await service.register({ email: 'a@b.vn', password: PASSWORD });
    renderPage(service);
    fill(/^Địa chỉ Email/, 'a@b.vn');
    fill(/^Mật khẩu/, PASSWORD);
    fill(/^Nhập lại mật khẩu/, PASSWORD);
    submit();
    expect(await screen.findByText(/Email này đã được đăng ký/)).toBeTruthy();
    fill(/^Địa chỉ Email/, 'c@b.vn');
    expect(screen.queryByText(/Email này đã được đăng ký/)).toBeNull();
  });

  it('shows a server failure in Vietnamese and sends one request per click', async () => {
    let release: () => void = () => {};
    const service: AccountService = {
      register: vi.fn(
        () =>
          new Promise<AccountView>((_, reject) => {
            release = () => reject(new ApiRequestError({ code: 'NETWORK_ERROR', message: 'down' }));
          }),
      ),
      login: vi.fn(),
      requestPasswordReset: vi.fn(),
      me: vi.fn(),
      logout: vi.fn(),
    };
    renderPage(service);
    fill(/^Địa chỉ Email/, 'a@b.vn');
    fill(/^Mật khẩu/, PASSWORD);
    fill(/^Nhập lại mật khẩu/, PASSWORD);
    submit();
    const busy = await screen.findByRole('button', { name: 'Đang tạo tài khoản…' });
    expect(busy).toHaveProperty('disabled', true);
    fireEvent.click(busy);
    release();
    expect((await screen.findByRole('alert')).textContent).toContain('Không kết nối được máy chủ');
    expect(service.register).toHaveBeenCalledTimes(1);
  });

  it('shows and hides the password', () => {
    renderPage(createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0 }));
    const input = screen.getByLabelText(/^Mật khẩu/);
    expect(input.getAttribute('type')).toBe('password');
    fireEvent.click(screen.getAllByRole('button', { name: 'Hiện mật khẩu' })[0]!);
    expect(input.getAttribute('type')).toBe('text');
  });

  it('opens the terms and privacy notes from the footer', () => {
    renderPage(createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0 }));
    fireEvent.click(screen.getByRole('button', { name: 'Bảo mật' }));
    expect(screen.getByRole('dialog', { name: 'Chính sách bảo mật' }).textContent).toContain(
      'Argon2id',
    );
  });
});
