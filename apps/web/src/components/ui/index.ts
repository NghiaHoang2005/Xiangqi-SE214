/**
 * Public barrel for the shared UI kit — SCRUM-129.
 * Import from '@/components/ui' (or relative path).
 */
export { Button } from './Button';
export type { ButtonProps, ButtonVariant, ButtonSize } from './Button';

export { Input } from './Input';
export type { InputProps } from './Input';

export { Badge } from './Badge';
export type { BadgeProps, BadgeVariant } from './Badge';

export { Dialog } from './Dialog';
export { ErrorNotice } from './ErrorNotice';
export type { ErrorNoticeProps } from './ErrorNotice';
export type { DialogProps } from './Dialog';

export { ToastProvider, ToastRegion, useCornerDock, useToast, useOptionalToast } from './Toast';
export type { ToastItem, ToastVariant } from './Toast';
