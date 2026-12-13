import { createPortal } from 'react-dom';
import { useCornerDock } from '../ui/Toast';
import { ConnCard, StatusDot } from './ConnectionBanner';

export interface AiErrorCardProps {
  /** False: the engine will not recover, so no retry is offered (AIErrorPayload.retryable). */
  retryable: boolean;
  retryDisabled?: boolean;
  onRetry: () => void;
  onClose: () => void;
}

/** UC-07 AI_UNAVAILABLE, in the same corner card as Figma "01. Home (E2: Mất kết nối)". */
export function AiErrorCard({ retryable, retryDisabled, onRetry, onClose }: AiErrorCardProps) {
  const dock = useCornerDock();
  const card = (
    <div className="match-conn-stack" role="alert">
      <ConnCard
        title="Máy tạm thời chưa sẵn sàng"
        message={
          retryable
            ? 'Bàn cờ được giữ nguyên, đồng hồ của máy vẫn chạy. Bấm thử lại để máy tìm nước đi.'
            : 'Máy không thể tiếp tục ván này. Bàn cờ được giữ nguyên, bạn vẫn có thể đầu hàng.'
        }
        onClose={onClose}
      >
        {retryable && (
          <button
            type="button"
            className="match-conn-retry"
            disabled={retryDisabled}
            onClick={onRetry}
          >
            Thử lại ngay
          </button>
        )}
        <StatusDot>{retryable ? 'Máy chưa trả lời' : 'Đã ngừng thử'}</StatusDot>
      </ConnCard>
    </div>
  );
  return dock ? createPortal(card, dock) : card;
}
