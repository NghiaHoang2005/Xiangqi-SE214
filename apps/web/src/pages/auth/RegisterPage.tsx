import {
  INITIAL_ELO,
  isValidEmail,
  normalizeEmail,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '@xiangqi/shared';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { errorView } from '../../lib/errorMessages';
import { ApiRequestError } from '../../lib/errors';
import { paths } from '../../routes';
import { loadAccountService } from '../../services/account';
import { AuthShell, type AuthLocationState } from './AuthShell';
import { AuthField, PasswordField } from './fields';
import { IconCheck, IconMail, IconPersonAdd } from './icons';

interface Errors {
  email?: string;
  password?: string;
  confirm?: string;
}

function validate(email: string, password: string, confirm: string): Errors {
  const errors: Errors = {};
  if (!email) errors.email = 'Vui lòng nhập email.';
  else if (!isValidEmail(email)) errors.email = 'Email chưa đúng định dạng, ví dụ: vidu@gmail.com.';
  if (password.length < PASSWORD_MIN_LENGTH) {
    errors.password = `Mật khẩu cần ít nhất ${PASSWORD_MIN_LENGTH} ký tự.`;
  } else if (password.length > PASSWORD_MAX_LENGTH) {
    errors.password = `Mật khẩu tối đa ${PASSWORD_MAX_LENGTH} ký tự.`;
  }
  if (confirm !== password) errors.confirm = 'Mật khẩu nhập lại chưa khớp.';
  return errors;
}

/** US-38 (UC-15, FR-31): register with email + password; the new account starts at Elo 1200. */
export function RegisterPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [serverError, setServerError] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [tried, setTried] = useState(false);

  // After the first submit, errors follow the typing so the player sees each one go away;
  // a server answer (e.g. email taken) stays until that field changes.
  const shown: Errors = {
    ...(tried ? validate(normalizeEmail(email), password, confirm) : {}),
    ...serverError,
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setTried(true);
    const clean = normalizeEmail(email);
    const found = validate(clean, password, confirm);
    setServerError({});
    setFormError(null);
    if (Object.keys(found).length > 0) return;

    setSubmitting(true);
    try {
      const service = await loadAccountService();
      await service.register({ email: clean, password });
      const state: AuthLocationState = { email: clean, registered: true };
      navigate(paths.login, { state });
    } catch (err) {
      const details = err instanceof ApiRequestError ? err.error.details : undefined;
      if (details?.reason === 'EMAIL_TAKEN') {
        setServerError({
          email: 'Email này đã được đăng ký. Hãy đăng nhập hoặc dùng email khác.',
        });
      } else if (details?.field === 'email' || details?.field === 'password') {
        setServerError({
          [details.field]:
            details.field === 'email'
              ? 'Email chưa đúng định dạng.'
              : `Mật khẩu cần từ ${PASSWORD_MIN_LENGTH} đến ${PASSWORD_MAX_LENGTH} ký tự.`,
        });
      } else {
        setFormError(
          errorView(err, {
            message: 'Không tạo được tài khoản. Vui lòng thử lại.',
            action: 'retry',
          }).message,
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const longEnough = password.length >= PASSWORD_MIN_LENGTH;
  const matches = confirm.length > 0 && confirm === password;

  return (
    <AuthShell
      title="Đăng ký tài khoản"
      mobileTitle="Tạo tài khoản kỳ thủ"
      mobileLead={`Đăng ký để đấu xếp hạng với Elo khởi điểm ${INITIAL_ELO} và lưu lịch sử ván cờ.`}
      switchPrompt="Đã có tài khoản kỳ thủ?"
      switchLabel="Đăng nhập"
      switchTo={paths.login}
    >
      <form className="auth-form" noValidate onSubmit={submit} aria-label="Đăng ký tài khoản">
        {formError && (
          <p className="auth-alert" role="alert">
            {formError}
          </p>
        )}
        <AuthField
          id="register-email"
          label="Địa chỉ Email"
          hint="Dùng để đăng nhập"
          error={shown.email}
          icon={<IconMail size={18} />}
        >
          {(aria) => (
            <input
              id="register-email"
              className="auth-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="vidu@gmail.com"
              maxLength={254}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setServerError({});
              }}
              {...aria}
            />
          )}
        </AuthField>
        <PasswordField
          id="register-password"
          label="Mật khẩu"
          hint={`Tối thiểu ${PASSWORD_MIN_LENGTH} ký tự`}
          error={shown.password}
          value={password}
          placeholder="Tạo mật khẩu của bạn"
          autoComplete="new-password"
          maxLength={PASSWORD_MAX_LENGTH}
          onChange={(v) => {
            setPassword(v);
            setServerError({});
          }}
        />
        <PasswordField
          id="register-confirm"
          label="Nhập lại mật khẩu"
          error={shown.confirm}
          value={confirm}
          placeholder="Nhập lại mật khẩu"
          autoComplete="new-password"
          maxLength={PASSWORD_MAX_LENGTH}
          onChange={setConfirm}
        />
        <ul className="auth-rules" aria-label="Yêu cầu mật khẩu">
          <li className={longEnough ? 'is-ok' : ''}>
            {longEnough && <IconCheck size={12} />} Ít nhất {PASSWORD_MIN_LENGTH} ký tự
          </li>
          <li className={matches ? 'is-ok' : ''}>
            {matches && <IconCheck size={12} />} Hai lần nhập giống nhau
          </li>
        </ul>
        <button type="submit" className="auth-submit" disabled={submitting}>
          <IconPersonAdd size={18} />
          {submitting ? 'Đang tạo tài khoản…' : 'Tạo tài khoản kỳ thủ'}
        </button>
      </form>
    </AuthShell>
  );
}
