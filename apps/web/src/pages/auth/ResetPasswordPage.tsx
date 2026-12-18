import {
  isValidEmail,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_RESET_TOKEN_TTL_MINUTES,
} from '@xiangqi/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, useOptionalToast } from '../../components/ui';
import { errorView } from '../../lib/errorMessages';
import { ApiRequestError } from '../../lib/errors';
import { paths } from '../../routes';
import { confirmPasswordReset, loadAccountService } from '../../services/account';
import { useAccountStore } from '../../stores/account';
import { AuthShell, type AuthLocationState } from './AuthShell';
import { AuthField, PasswordField } from './fields';
import { IconCheck, IconMail } from './icons';

interface ResetErrors {
  newPassword?: string;
  confirm?: string;
}

function validateNewPassword(password: string, confirm: string): ResetErrors {
  const errors: ResetErrors = {};
  if (password.length < PASSWORD_MIN_LENGTH) {
    errors.newPassword = `Mật khẩu mới cần ít nhất ${PASSWORD_MIN_LENGTH} ký tự.`;
  } else if (password.length > PASSWORD_MAX_LENGTH) {
    errors.newPassword = `Mật khẩu mới tối đa ${PASSWORD_MAX_LENGTH} ký tự.`;
  }
  if (confirm !== password) errors.confirm = 'Mật khẩu nhập lại chưa khớp.';
  return errors;
}

function tokenErrorMessage(reason: unknown): string {
  if (reason === 'TOKEN_EXPIRED') {
    return `Liên kết đặt lại mật khẩu đã hết hạn (hiệu lực ${PASSWORD_RESET_TOKEN_TTL_MINUTES} phút). Vui lòng tạo yêu cầu khôi phục mới.`;
  }
  if (reason === 'TOKEN_USED') {
    return 'Liên kết đặt lại mật khẩu đã được sử dụng. Mỗi liên kết chỉ dùng một lần; vui lòng tạo yêu cầu khôi phục mới.';
  }
  return 'Liên kết đặt lại mật khẩu không hợp lệ. Mật khẩu của bạn chưa bị thay đổi.';
}

/**
 * US-40 (UC-17, FR-34, AC-24): request a reset link or confirm a new password from ?token=.
 */
export function ResetPasswordPage() {
  const navigate = useNavigate();
  const toast = useOptionalToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlToken = searchParams.get('token')?.trim() ?? '';

  const [requestMode, setRequestMode] = useState(urlToken.length === 0);

  const requestEmailRef = useRef<HTMLInputElement>(null);

  // Request-link state (when no token or requesting a new link after expiry/use)
  const [email, setEmail] = useState('');
  const [emailTried, setEmailTried] = useState(false);
  const [emailServerError, setEmailServerError] = useState<string | null>(null);
  const [requestFormError, setRequestFormError] = useState<string | null>(null);
  const [requestSending, setRequestSending] = useState(false);
  const [requestSent, setRequestSent] = useState(false);

  // Confirm-reset state (when ?token= is present)
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [resetTried, setResetTried] = useState(false);
  const [serverErrors, setServerErrors] = useState<ResetErrors>({});
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setRequestMode(urlToken.length === 0);
    setEmailTried(false);
    setEmailServerError(null);
    setRequestFormError(null);
    setRequestSent(false);
    setNewPassword('');
    setConfirm('');
    setResetTried(false);
    setTokenError(null);
    setFormError(null);
    setServerErrors({});
  }, [urlToken]);

  const cleanEmail = normalizeEmail(email);
  const emailError = !emailTried
    ? emailServerError
    : !cleanEmail
      ? 'Vui lòng nhập email.'
      : !isValidEmail(cleanEmail)
        ? 'Email chưa đúng định dạng, ví dụ: vidu@gmail.com.'
        : emailServerError;

  const shownResetErrors: ResetErrors = {
    ...(resetTried ? validateNewPassword(newPassword, confirm) : {}),
    ...serverErrors,
  };

  function switchToRequestMode() {
    setRequestMode(true);
    setRequestSent(false);
    setEmailServerError(null);
    setRequestFormError(null);
    setTokenError(null);
    setFormError(null);
    if (searchParams.has('token')) {
      const next = new URLSearchParams(searchParams);
      next.delete('token');
      setSearchParams(next, { replace: true });
    }
    queueMicrotask(() => requestEmailRef.current?.focus());
  }

  async function submitRequest(e: FormEvent) {
    e.preventDefault();
    if (requestSending) return;
    setEmailTried(true);
    setEmailServerError(null);
    setRequestFormError(null);
    if (!isValidEmail(cleanEmail)) return;

    setRequestSending(true);
    try {
      await (await loadAccountService()).requestPasswordReset({ email: cleanEmail });
      setRequestSent(true);
    } catch (err) {
      setRequestFormError(
        errorView(err, {
          message: 'Không gửi được yêu cầu khôi phục. Vui lòng thử lại.',
          action: 'retry',
        }).message,
      );
    } finally {
      setRequestSending(false);
    }
  }

  async function submitConfirm(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setResetTried(true);
    setServerErrors({});
    setTokenError(null);
    setFormError(null);

    const found = validateNewPassword(newPassword, confirm);
    if (Object.keys(found).length > 0) return;

    setSubmitting(true);
    try {
      await confirmPasswordReset({ token: urlToken, newPassword });
      // AC-24: all existing refresh tokens are revoked on password change.
      useAccountStore.getState().setAccount(null);
      toast?.show({
        variant: 'success',
        message: 'Đặt lại mật khẩu thành công. Vui lòng đăng nhập lại.',
      });
      const state: AuthLocationState = { passwordReset: true };
      navigate(paths.login, { replace: true, state });
    } catch (err) {
      const details = err instanceof ApiRequestError ? err.error.details : undefined;
      if (details?.field === 'token') {
        setTokenError(tokenErrorMessage(details.reason));
      } else if (details?.field === 'newPassword') {
        setServerErrors({
          newPassword: `Mật khẩu mới cần từ ${PASSWORD_MIN_LENGTH} đến ${PASSWORD_MAX_LENGTH} ký tự.`,
        });
      } else {
        setFormError(
          errorView(err, {
            message: 'Không đặt lại được mật khẩu. Vui lòng thử lại.',
            action: 'retry',
          }).message,
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const lengthOk =
    newPassword.length >= PASSWORD_MIN_LENGTH && newPassword.length <= PASSWORD_MAX_LENGTH;
  const matchOk = confirm.length > 0 && confirm === newPassword;

  return (
    <AuthShell
      title="Đặt lại mật khẩu"
      mobileTitle="Khôi phục mật khẩu"
      mobileLead="Đặt lại mật khẩu mới hoặc yêu cầu liên kết khôi phục qua email đã đăng ký."
      switchPrompt="Đã nhớ mật khẩu?"
      switchLabel="Quay lại đăng nhập"
      switchTo={paths.login}
    >
      {requestMode ? (
        <div className="auth-form">
          <h2 className="auth-subhead">Quên mật khẩu</h2>
          <p className="auth-sublead">
            Nhập email đã đăng ký để nhận liên kết đặt lại mật khẩu một lần (hiệu lực{' '}
            {PASSWORD_RESET_TOKEN_TTL_MINUTES} phút).
          </p>

          {requestSent ? (
            <div className="auth-form">
              <p className="auth-alert is-ok" role="status">
                Nếu email này đã đăng ký, hướng dẫn đặt lại mật khẩu có hiệu lực{' '}
                {PASSWORD_RESET_TOKEN_TTL_MINUTES} phút sẽ được gửi tới hộp thư của bạn trong ít
                phút.
              </p>
              <div className="auth-reset-actions">
                <Button variant="secondary" onClick={() => setRequestSent(false)}>
                  Gửi lại yêu cầu khác
                </Button>
                <Link to={paths.login} className="auth-switch-link">
                  Về trang đăng nhập
                </Link>
              </div>
            </div>
          ) : (
            <form
              className="auth-form"
              noValidate
              onSubmit={submitRequest}
              aria-label="Yêu cầu đặt lại mật khẩu"
            >
              {requestFormError && (
                <p className="auth-alert" role="alert">
                  {requestFormError}
                </p>
              )}
              <AuthField
                id="reset-request-email"
                label="Địa chỉ Email"
                hint="Email tài khoản"
                error={emailError}
                icon={<IconMail size={18} />}
              >
                {(aria) => (
                  <input
                    ref={requestEmailRef}
                    id="reset-request-email"
                    className="auth-input"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    placeholder="vidu@gmail.com"
                    maxLength={254}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setEmailServerError(null);
                      setRequestFormError(null);
                    }}
                    {...aria}
                  />
                )}
              </AuthField>
              <button type="submit" className="auth-submit" disabled={requestSending}>
                {requestSending ? 'Đang gửi yêu cầu…' : 'Gửi liên kết đặt lại mật khẩu'}
              </button>
            </form>
          )}
        </div>
      ) : (
        <form
          className="auth-form"
          noValidate
          onSubmit={submitConfirm}
          aria-label="Đặt lại mật khẩu"
        >
          <h2 className="auth-subhead">Tạo mật khẩu mới</h2>
          <p className="auth-sublead">
            Sau khi đổi mật khẩu thành công, mọi phiên đăng nhập cũ sẽ được thu hồi để bảo vệ tài
            khoản.
          </p>

          {tokenError && (
            <div className="auth-alert" role="alert">
              <p style={{ margin: '0 0 8px' }}>{tokenError}</p>
              <button type="button" className="auth-link-btn" onClick={switchToRequestMode}>
                Yêu cầu liên kết khôi phục mới →
              </button>
            </div>
          )}

          {formError && (
            <p className="auth-alert" role="alert">
              {formError}
            </p>
          )}

          <PasswordField
            id="reset-new-password"
            label="Mật khẩu mới"
            hint={`${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} ký tự`}
            error={shownResetErrors.newPassword}
            value={newPassword}
            placeholder="Nhập mật khẩu mới"
            autoComplete="new-password"
            maxLength={PASSWORD_MAX_LENGTH}
            onChange={(value) => {
              setNewPassword(value);
              setServerErrors((prev) => ({ ...prev, newPassword: undefined }));
            }}
          />

          <PasswordField
            id="reset-confirm-password"
            label="Nhập lại mật khẩu mới"
            error={shownResetErrors.confirm}
            value={confirm}
            placeholder="Nhập lại mật khẩu mới"
            autoComplete="new-password"
            maxLength={PASSWORD_MAX_LENGTH}
            onChange={(value) => {
              setConfirm(value);
              setServerErrors((prev) => ({ ...prev, confirm: undefined }));
            }}
          />

          <ul className="auth-rules" aria-label="Quy tắc mật khẩu">
            <li className={lengthOk ? 'is-ok' : ''}>
              {lengthOk && <IconCheck size={14} />} Từ {PASSWORD_MIN_LENGTH} đến{' '}
              {PASSWORD_MAX_LENGTH} ký tự
            </li>
            <li className={matchOk ? 'is-ok' : ''}>
              {matchOk && <IconCheck size={14} />} Hai lần nhập khớp nhau
            </li>
          </ul>

          <button type="submit" className="auth-submit" disabled={submitting}>
            {submitting ? 'Đang cập nhật…' : 'Cập nhật mật khẩu'}
          </button>
        </form>
      )}
    </AuthShell>
  );
}
