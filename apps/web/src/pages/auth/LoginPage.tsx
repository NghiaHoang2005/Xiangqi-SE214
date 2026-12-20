import { INITIAL_ELO, isValidEmail, normalizeEmail, PASSWORD_MIN_LENGTH } from '@xiangqi/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, Dialog, useOptionalToast } from '../../components/ui';
import { features } from '../../features';
import { errorView } from '../../lib/errorMessages';
import { ApiRequestError } from '../../lib/errors';
import { paths } from '../../routes';
import { loadAccountService } from '../../services/account';
import { useAccountStore } from '../../stores/account';
import { AuthShell, type AuthLocationState } from './AuthShell';
import { AuthField, PasswordField } from './fields';
import { IconAt, IconMail, IconSwords } from './icons';

const WRONG_LOGIN = 'Email hoặc mật khẩu không đúng. Vui lòng thử lại.';

const mmss = (seconds: number) =>
  `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

/** "Quên mật khẩu?": asks for the email; the answer never says whether it has an account. */
function ForgotPasswordDialog({
  open,
  initialEmail,
  onClose,
}: {
  open: boolean;
  initialEmail: string;
  onClose: () => void;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!open) return;
    setEmail(initialEmail);
    setError(null);
    setSent(false);
  }, [open, initialEmail]);

  async function send(e: FormEvent) {
    e.preventDefault();
    const clean = normalizeEmail(email);
    if (!isValidEmail(clean)) {
      setError('Email chưa đúng định dạng, ví dụ: vidu@gmail.com.');
      return;
    }
    setSending(true);
    setError(null);
    try {
      await (await loadAccountService()).requestPasswordReset({ email: clean });
      setSent(true);
    } catch (err) {
      setError(
        errorView(err, { message: 'Không gửi được yêu cầu. Vui lòng thử lại.', action: 'retry' })
          .message,
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Quên mật khẩu"
      description="Nhập email đã đăng ký, chúng tôi sẽ gửi hướng dẫn đặt lại mật khẩu."
    >
      {sent ? (
        <div className="auth-form">
          <p className="auth-alert is-ok" role="status">
            Nếu email này đã đăng ký, hướng dẫn đặt lại mật khẩu sẽ được gửi tới hộp thư của bạn
            trong ít phút.
          </p>
          <Button onClick={onClose}>Đã hiểu</Button>
        </div>
      ) : (
        <form className="auth-form" noValidate onSubmit={send}>
          <AuthField
            id="forgot-email"
            label="Địa chỉ Email"
            error={error}
            icon={<IconMail size={18} />}
          >
            {(aria) => (
              <input
                id="forgot-email"
                className="auth-input"
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder="vidu@gmail.com"
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                {...aria}
              />
            )}
          </AuthField>
          <button type="submit" className="auth-submit" disabled={sending}>
            {sending ? 'Đang gửi…' : 'Gửi hướng dẫn'}
          </button>
        </form>
      )}
    </Dialog>
  );
}

/** US-39 (UC-16, FR-32): email + password login, with the 15-minute lock after 5 wrong tries. */
export function LoginPage() {
  const navigate = useNavigate();
  const toast = useOptionalToast();
  const setAccount = useAccountStore((s) => s.setAccount);
  const arrived = (useLocation().state ?? {}) as AuthLocationState;

  const [email, setEmail] = useState(arrived.email ?? '');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [tried, setTried] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [locks, setLocks] = useState<Record<string, number>>({});
  const [now, setNow] = useState(() => Date.now());
  const [forgotOpen, setForgotOpen] = useState(false);

  const clean = normalizeEmail(email);
  const lockedUntil = locks[clean] ?? 0;
  const lockLeft = Math.max(0, Math.ceil((lockedUntil - now) / 1000));
  useEffect(() => {
    if (!lockedUntil) return;
    const current = Date.now();
    setNow(current);
    if (current >= lockedUntil) return;
    const id = setInterval(() => {
      const current = Date.now();
      if (current >= lockedUntil) clearInterval(id);
      setNow(current);
    }, 1000);
    return () => clearInterval(id);
  }, [lockedUntil]);

  const emailError = !tried
    ? null
    : !clean
      ? 'Vui lòng nhập email.'
      : !isValidEmail(clean)
        ? 'Email chưa đúng định dạng, ví dụ: vidu@gmail.com.'
        : null;
  const passwordError = tried && !password ? 'Vui lòng nhập mật khẩu.' : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (submitting || lockLeft > 0) return;
    setTried(true);
    setFormError(null);
    if (!isValidEmail(clean) || !password) return;

    setSubmitting(true);
    try {
      const service = await loadAccountService();
      const account = await service.login({ email: clean, password, remember });
      setAccount(account);
      toast?.show({ variant: 'success', message: `Đăng nhập thành công. Chào ${account.email}!` });
      navigate(paths.home);
    } catch (err) {
      const apiError = err instanceof ApiRequestError ? err.error : null;
      setPassword('');
      if (apiError?.code === 'RATE_LIMITED') {
        const seconds = Number(apiError.details?.retryAfterSeconds) || 15 * 60;
        setNow(Date.now());
        const until = Date.now() + seconds * 1000;
        setLocks((previous) => ({ ...previous, [clean]: until }));
      } else if (apiError?.code === 'ACCESS_DENIED') {
        setFormError(WRONG_LOGIN);
      } else {
        setFormError(
          errorView(err, { message: 'Không đăng nhập được. Vui lòng thử lại.', action: 'retry' })
            .message,
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const locked = lockLeft > 0;

  return (
    <AuthShell
      title="Đăng nhập"
      mobileTitle="Chào mừng trở lại!"
      mobileLead="Đăng nhập để tham gia đấu xếp hạng Elo và lưu trữ lịch sử ván cờ."
      switchPrompt="Chưa có tài khoản kỳ thủ?"
      switchLabel="Đăng ký ngay"
      switchTo={paths.register}
    >
      <form className="auth-form" noValidate onSubmit={submit} aria-label="Đăng nhập">
        {arrived.registered && !formError && !locked && (
          <p className="auth-alert is-ok" role="status">
            Tạo tài khoản thành công với Elo khởi điểm {INITIAL_ELO}. Hãy đăng nhập để bắt đầu.
          </p>
        )}
        {arrived.passwordReset && !formError && !locked && (
          <p className="auth-alert is-ok" role="status">
            Đặt lại mật khẩu thành công. Hãy đăng nhập bằng mật khẩu mới của bạn.
          </p>
        )}
        {locked && (
          <p className="auth-alert" role="alert">
            Bạn đã đăng nhập sai quá nhiều lần nên tạm thời bị khóa. Vui lòng thử lại sau{' '}
            <strong>{mmss(lockLeft)}</strong>.
          </p>
        )}
        {formError && !locked && (
          <p className="auth-alert" role="alert">
            {formError}
          </p>
        )}
        <AuthField
          id="login-email"
          label="Địa chỉ Email"
          hint="Tài khoản cờ"
          error={emailError}
          icon={<IconAt size={18} />}
        >
          {(aria) => (
            <input
              id="login-email"
              className="auth-input"
              type="email"
              inputMode="email"
              autoComplete="username"
              placeholder="vidu@gmail.com"
              maxLength={254}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              {...aria}
            />
          )}
        </AuthField>
        <PasswordField
          id="login-password"
          label="Mật khẩu"
          hint={`Tối thiểu ${PASSWORD_MIN_LENGTH} ký tự`}
          error={passwordError}
          value={password}
          placeholder="Nhập mật khẩu của bạn"
          autoComplete="current-password"
          onChange={setPassword}
        />
        <div className="auth-row">
          <label className="auth-check">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <span className="is-desktop-inline">Ghi nhớ đăng nhập</span>
            <span className="is-mobile-inline">Ghi nhớ</span>
          </label>
          {features.passwordReset && (
            <button type="button" className="auth-link-btn" onClick={() => setForgotOpen(true)}>
              Quên mật khẩu?
            </button>
          )}
        </div>
        <button type="submit" className="auth-submit" disabled={submitting || locked}>
          <IconSwords size={18} />
          {submitting ? (
            'Đang đăng nhập…'
          ) : (
            <>
              <span className="is-desktop-inline">Đăng nhập vào bàn cờ</span>
              <span className="is-mobile-inline">Đăng nhập</span>
            </>
          )}
        </button>
      </form>
      {features.passwordReset && (
        <ForgotPasswordDialog
          open={forgotOpen}
          initialEmail={email}
          onClose={() => setForgotOpen(false)}
        />
      )}
    </AuthShell>
  );
}
