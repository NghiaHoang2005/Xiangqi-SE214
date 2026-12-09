import type { MatchResult, Side } from '@xiangqi/shared';
import { describeResult, type MatchOutcome } from '../../match/matchResult';
import { Badge, Button, Dialog, type BadgeVariant } from '../ui';

const OUTCOME_BADGE: Record<MatchOutcome, { variant: BadgeVariant; icon: string; text: string }> = {
  WIN: { variant: 'success', icon: '✓', text: 'Thắng' },
  LOSS: { variant: 'danger', icon: '✕', text: 'Thua' },
  DRAW: { variant: 'neutral', icon: '=', text: 'Hòa' },
  NEUTRAL: { variant: 'neutral', icon: '●', text: 'Kết thúc' },
};

export interface ResultDialogProps {
  open: boolean;
  result: MatchResult;
  mySide: Side | null;
  onClose: () => void;
  onHome: () => void;
}

/** Result screen shown once the server has finalized the match (UC-13, FR-19, AC-07). */
export function ResultDialog({ open, result, mySide, onClose, onHome }: ResultDialogProps) {
  const view = describeResult(result, mySide);
  const badge = OUTCOME_BADGE[view.outcome];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={view.title}
      description={view.reason}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Xem bàn cờ
          </Button>
          <Button onClick={onHome}>Về trang chủ</Button>
        </>
      }
    >
      <div className="result-dialog-body" data-outcome={view.outcome}>
        <Badge variant={badge.variant} icon={badge.icon} className="result-outcome-badge">
          {badge.text}
        </Badge>
        <p className="muted result-dialog-note">Bàn cờ đã khóa, không thể đi thêm nước nào.</p>
      </div>
    </Dialog>
  );
}
