/**
 * Dialog component — US-07, SCRUM-129.
 * Modal with focus trap, Esc-to-close, backdrop click, and proper ARIA roles.
 * Accessibility: role="dialog", aria-modal, aria-labelledby (NFR-16).
 */
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from 'react';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  /** Action buttons rendered in the footer (e.g. <Button>, <Button variant="danger">). */
  footer?: ReactNode;
  /** Shown in a tinted box before the title (Figma UI Kit 46:2870). */
  icon?: ReactNode;
  /** False: only the footer buttons close it (no Esc, backdrop click or ✕), for choices that must be explicit. */
  dismissible?: boolean;
  children?: ReactNode;
}

/** All keyboard-focusable elements. */
const FOCUSABLE =
  'a[href],button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),[tabindex]:not([tabindex="-1"])';

export function Dialog({
  open,
  onClose,
  title,
  description,
  footer,
  icon,
  dismissible = true,
  children,
}: DialogProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<Element | null>(null);

  /*
   * Save the trigger element and focus first focusable element when dialog opens.
   * Review fix (SCRUM-129): Capture document.activeElement BEFORE moving focus
   * into the dialog panel, so that the original trigger is preserved.
   */
  useEffect(() => {
    if (!open) return;
    triggerRef.current = document.activeElement;
    // A footer button marked data-autofocus (e.g. Hủy on a destructive dialog) wins.
    const first =
      panelRef.current?.querySelector<HTMLElement>('[data-autofocus]') ??
      panelRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
  }, [open]);

  /*
   * Restore focus to the trigger element when dialog closes.
   * Review fix (SCRUM-129): Ensure focus returns to the original trigger instead of <body>.
   */
  useEffect(() => {
    if (!open) {
      (triggerRef.current as HTMLElement | null)?.focus();
    }
  }, [open]);

  /* Focus trap inside the dialog */
  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      if (dismissible) onClose();
      return;
    }
    if (e.key !== 'Tab') return;

    const focusable = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (!focusable.length) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  /* Close on backdrop click (not on panel click) */
  function handleBackdropClick(e: MouseEvent<HTMLDivElement>) {
    if (dismissible && e.target === e.currentTarget) onClose();
  }

  if (!open) return null;

  return (
    <div className="dialog-backdrop" onClick={handleBackdropClick} onKeyDown={handleKeyDown}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="dialog-panel"
      >
        {dismissible && (
          <button
            type="button"
            className="dialog-close-btn"
            onClick={onClose}
            aria-label="Đóng hộp thoại"
          >
            ✕
          </button>
        )}

        <div className={icon ? 'dialog-header has-icon' : 'dialog-header'}>
          {icon && (
            <span className="dialog-icon" aria-hidden="true">
              {icon}
            </span>
          )}
          <h2 id={titleId} className="dialog-title">
            {title}
          </h2>
        </div>

        {description && <p className="dialog-description">{description}</p>}

        {children}

        {footer && <div className="dialog-footer">{footer}</div>}
      </div>
    </div>
  );
}
