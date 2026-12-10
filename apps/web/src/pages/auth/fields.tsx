import { useState, type ReactNode } from 'react';
import { IconEye, IconEyeOff, IconLock } from './icons';

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  error?: string | null;
  icon: ReactNode;
  children: (aria: { 'aria-invalid': boolean; 'aria-describedby'?: string }) => ReactNode;
  after?: ReactNode;
}

/** Label + icon input + inline error, linked for screen readers (NFR-16). */
export function AuthField({ id, label, hint, error, icon, children, after }: FieldProps) {
  const errorId = `${id}-error`;
  return (
    <div className="auth-field">
      <div className="auth-label-row">
        <label className="auth-label" htmlFor={id}>
          {label} <span className="auth-req">*</span>
        </label>
        {hint && <span className="auth-hint">{hint}</span>}
      </div>
      <div className="auth-input-wrap">
        <span className="auth-input-icon" aria-hidden="true">
          {icon}
        </span>
        {children({ 'aria-invalid': !!error, 'aria-describedby': error ? errorId : undefined })}
        {after}
      </div>
      {error && (
        <p id={errorId} className="auth-field-error">
          {error}
        </p>
      )}
    </div>
  );
}

interface PasswordFieldProps {
  id: string;
  label: string;
  hint?: string;
  error?: string | null;
  value: string;
  placeholder: string;
  autoComplete: 'current-password' | 'new-password';
  maxLength?: number;
  onChange: (value: string) => void;
}

export function PasswordField({
  id,
  label,
  hint,
  error,
  value,
  placeholder,
  autoComplete,
  maxLength,
  onChange,
}: PasswordFieldProps) {
  const [shown, setShown] = useState(false);
  return (
    <AuthField
      id={id}
      label={label}
      hint={hint}
      error={error}
      icon={<IconLock size={18} />}
      after={
        <button
          type="button"
          className="auth-eye"
          aria-label={shown ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
          aria-pressed={shown}
          onClick={() => setShown((s) => !s)}
        >
          {shown ? <IconEyeOff size={18} /> : <IconEye size={18} />}
        </button>
      }
    >
      {(aria) => (
        <input
          id={id}
          className="auth-input"
          type={shown ? 'text' : 'password'}
          autoComplete={autoComplete}
          maxLength={maxLength}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          {...aria}
        />
      )}
    </AuthField>
  );
}
