import { ACTION_LABEL, type ErrorAction, type ErrorView } from '../../lib/errorMessages';
import { Button } from './Button';

export interface ErrorNoticeProps {
  error: ErrorView;
  /** Runs the error's next step; Về trang chủ is always offered as the way out. */
  onAction: (action: ErrorAction) => void;
}

/** Full-screen error with the next step as a button (FR-25, US-30). */
export function ErrorNotice({ error, onAction }: ErrorNoticeProps) {
  const label = error.action === 'home' ? null : ACTION_LABEL[error.action];
  return (
    <>
      <p role="alert">{error.message}</p>
      <div className="room-join-actions">
        {label && <Button onClick={() => onAction(error.action)}>{label}</Button>}
        <Button variant="secondary" onClick={() => onAction('home')}>
          {ACTION_LABEL.home}
        </Button>
      </div>
    </>
  );
}
