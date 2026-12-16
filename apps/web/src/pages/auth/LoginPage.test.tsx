import type { AccountView } from '@xiangqi/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../lib/errors';
import { setAccountServiceForTests, type AccountService } from '../../services/account';
import { createMockAccountService } from '../../services/mock/account';
import { createMemoryStorage } from '../../services/mock/util';
import { useAccountStore } from '../../stores/account';
import type { AuthLocationState } from './AuthShell';
import { LoginPage } from './LoginPage';

const PASSWORD = 'a'.repeat(15);

function renderPage(service: AccountService, state?: AuthLocationState) {
  setAccountServiceForTests(service);
  return render(
    <MemoryRouter
      initialEntries={[{ pathname: '/login', state }]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/" element={<p>Trang chủ</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function mockWithAccount(now?: () => number) {
  const service = createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0, now });
  await service.register({ email: 'a@b.vn', password: PASSWORD });
  return service;
}

const fill = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => fireEvent.submit(screen.getByRole('form', { name: 'Đăng nhập' }));

afterEach(() => {
  cleanup();
  setAccountServiceForTests(null);
  useAccountStore.setState({ account: null });
  vi.useRealTimers();
});

describe('LoginPage (US-39)', () => {
  it('signs in with email + password, remembers the account and goes home', async () => {
    const service = await mockWithAccount();
    const login = vi.spyOn(service, 'login');
    renderPage(service);
    fill(/^Địa chỉ Email/, ' A@B.vn ');
    fill(/^Mật khẩu/, PASSWORD);
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false);
    submit();
    expect(await screen.findByText('Trang chủ')).toBeTruthy();
    expect(login).toHaveBeenCalledWith({ email: 'a@b.vn', password: PASSWORD, remember: false });
    expect(useAccountStore.getState().account?.email).toBe('a@b.vn');
  });

  it('gives one message for an unknown email and a wrong password (US-39)', async () => {
    const service = await mockWithAccount();
    renderPage(service);
    fill(/^Địa chỉ Email/, 'a@b.vn');
    fill(/^Mật khẩu/, 'b'.repeat(16));
    submit();
    const wrong = (await screen.findByRole('alert')).textContent;
    fill(/^Địa chỉ Email/, 'nobody@b.vn');
    fill(/^Mật khẩu/, 'b'.repeat(16));
    submit();
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toBe(wrong);
    expect(wrong).toBe('Email hoặc mật khẩu không đúng. Vui lòng thử lại.');
    // The wrong password is cleared, the email kept.
    expect((screen.getByLabelText(/^Mật khẩu/) as HTMLInputElement).value).toBe('');
  });

  it('locks after 5 wrong tries, counts down and unlocks', async () => {
    // Fake clock from the start, so the countdown interval is a fake one too.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setInterval', 'clearInterval', 'Date'] });
    const service = await mockWithAccount();
    renderPage(service);
    for (let i = 0; i < 5; i++) {
      fill(/^Địa chỉ Email/, 'a@b.vn');
      fill(/^Mật khẩu/, 'b'.repeat(16));
      submit();
      await screen.findByRole('alert');
      // Wait for this attempt to finish before the next one.
      await screen.findByRole('button', { name: /Đăng nhập vào bàn cờ/ });
    }
    expect(screen.getByRole('alert').textContent).toMatch(/tạm thời bị khóa.*15:00/);
    const button = screen.getByRole('button', { name: /Đăng nhập vào bàn cờ/ });
    expect(button).toHaveProperty('disabled', true);

    vi.setSystemTime(Date.now() + 61_000);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole('alert').textContent).toMatch(/13:5\d|14:0\d/);
    vi.setSystemTime(Date.now() + 15 * 60_000);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button).toHaveProperty('disabled', false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the lock on the submitted email when switching accounts', async () => {
    const service = await mockWithAccount();
    await service.register({ email: 'other@b.vn', password: PASSWORD });
    for (let i = 0; i < 5; i++) {
      await service.login({ email: 'a@b.vn', password: 'wrong', remember: false }).catch(() => {});
    }
    renderPage(service);
    fill(/^Địa chỉ Email/, 'a@b.vn');
    fill(/^Mật khẩu/, PASSWORD);
    submit();
    expect((await screen.findByRole('alert')).textContent).toContain('tạm thời bị khóa');
    fill(/^Địa chỉ Email/, 'other@b.vn');
    expect(screen.queryByRole('alert')).toBeNull();
    fill(/^Địa chỉ Email/, 'A@B.vn');
    expect(screen.getByRole('alert')).toBeTruthy();
    fill(/^Địa chỉ Email/, 'other@b.vn');
    fill(/^Mật khẩu/, PASSWORD);
    submit();
    expect(await screen.findByText('Trang chủ')).toBeTruthy();
  });

  it('fills the email after registering and says the account is ready', () => {
    renderPage(createMockAccountService({ storage: createMemoryStorage(), latencyMs: 0 }), {
      email: 'moi@b.vn',
      registered: true,
    });
    expect((screen.getByLabelText(/^Địa chỉ Email/) as HTMLInputElement).value).toBe('moi@b.vn');
    expect(screen.getByRole('status').textContent).toContain('Elo khởi điểm 1200');
  });

  it('checks the fields before calling the server', async () => {
    const service = await mockWithAccount();
    const login = vi.spyOn(service, 'login');
    renderPage(service);
    fill(/^Địa chỉ Email/, 'khong-phai-email');
    submit();
    expect(screen.getByText(/Email chưa đúng định dạng/)).toBeTruthy();
    expect(screen.getByText('Vui lòng nhập mật khẩu.')).toBeTruthy();
    expect(login).not.toHaveBeenCalled();
  });

  it('shows a network failure in Vietnamese', async () => {
    const service: AccountService = {
      register: vi.fn(),
      login: vi.fn(async (): Promise<AccountView> => {
        throw new ApiRequestError({ code: 'NETWORK_ERROR', message: 'down' });
      }),
      requestPasswordReset: vi.fn(),
      me: vi.fn(),
      logout: vi.fn(),
    };
    renderPage(service);
    fill(/^Địa chỉ Email/, 'a@b.vn');
    fill(/^Mật khẩu/, PASSWORD);
    submit();
    expect((await screen.findByRole('alert')).textContent).toContain('Không kết nối được máy chủ');
  });

  it('sends a reset request without telling whether the email exists', async () => {
    const service = await mockWithAccount();
    const reset = vi.spyOn(service, 'requestPasswordReset');
    renderPage(service);
    fill(/^Địa chỉ Email/, 'nobody@b.vn');
    fireEvent.click(screen.getByRole('button', { name: 'Quên mật khẩu?' }));
    const dialog = screen.getByRole('dialog', { name: 'Quên mật khẩu' });
    expect((dialog.querySelector('#forgot-email') as HTMLInputElement).value).toBe('nobody@b.vn');
    fireEvent.click(screen.getByRole('button', { name: 'Gửi hướng dẫn' }));
    expect((await screen.findByText(/Nếu email này đã đăng ký/)).textContent).toBeTruthy();
    expect(reset).toHaveBeenCalledWith({ email: 'nobody@b.vn' });
  });
});
