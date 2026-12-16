import type { MatchResult, PlayerRatingChange, Side } from '@xiangqi/shared';
import { describeResult, type MatchOutcome } from '../../match/matchResult';
import { Badge, Button, Dialog, type BadgeVariant } from '../ui';

const OUTCOME_BADGE: Record<MatchOutcome, { variant: BadgeVariant; icon: string; text: string }> = {
  WIN: { variant: 'success', icon: '✓', text: 'Thắng' },
  LOSS: { variant: 'danger', icon: '✕', text: 'Thua' },
  DRAW: { variant: 'neutral', icon: '=', text: 'Hòa' },
  NEUTRAL: { variant: 'neutral', icon: '●', text: 'Kết thúc' },
};

function formatDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : `${delta}`;
}

function deltaMeta(delta: number): { variant: BadgeVariant; icon: string } {
  if (delta > 0) return { variant: 'success', icon: '▲' };
  if (delta < 0) return { variant: 'danger', icon: '▼' };
  return { variant: 'neutral', icon: '=' };
}

export interface ResultDialogProps {
  open: boolean;
  result: MatchResult;
  mySide: Side | null;
  /** Ranked only (FR-40): settled Elo and signed delta for the viewer. */
  ratingChange?: PlayerRatingChange | null;
  onClose: () => void;
  onHome: () => void;
}

/** Result screen shown once the server has finalized the match (UC-13, FR-19, UC-19). */
export function ResultDialog({
  open,
  result,
  mySide,
  ratingChange = null,
  onClose,
  onHome,
}: ResultDialogProps) {
  const view = describeResult(result, mySide);
  const badge = OUTCOME_BADGE[view.outcome];
  const eloMeta = ratingChange ? deltaMeta(ratingChange.delta) : null;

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
        {ratingChange && eloMeta && (
          <div className="result-elo-box" aria-label="Thay đổi Elo">
            <div className="result-elo-head">
              <span className="result-elo-label">Elo mới</span>
              <strong className="result-elo-value">{ratingChange.ratingAfter}</strong>
              <Badge variant={eloMeta.variant} icon={eloMeta.icon} className="result-elo-delta">
                {formatDelta(ratingChange.delta)} Elo
              </Badge>
            </div>
            <p className="muted result-elo-note">
              Từ {ratingChange.ratingBefore} → {ratingChange.ratingAfter} Elo
            </p>
          </div>
        )}
        <p className="muted result-dialog-note">Bàn cờ đã khóa, không thể đi thêm nước nào.</p>
      </div>
    </Dialog>
  );
}
