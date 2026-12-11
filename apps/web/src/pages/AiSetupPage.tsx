import {
  ErrorCode,
  TIME_CONTROL_PRESETS,
  type AiDifficulty,
  type SidePreference,
} from '@xiangqi/shared';
import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../components/ui';
import { errorView } from '../lib/errorMessages';
import { CLOCK_NAMES, clockHint, timeControlKey } from '../room/timeControl';
import { paths } from '../routes';
import { getServices } from '../services';
import { withSession } from '../session/bootstrap';
import { useConnectionStore } from '../stores/connection';
import { useSessionStore } from '../stores/session';

const DIFFICULTY_OPTIONS: { value: AiDifficulty; label: string; hint: string }[] = [
  { value: 'EASY', label: 'Dễ', hint: 'Phù hợp làm quen, phản hồi nhanh' },
  { value: 'MEDIUM', label: 'Vừa', hint: 'Cân bằng chiến thuật (tính trước 3 nước)' },
  { value: 'HARD', label: 'Khó', hint: 'Thử thách cao (tính trước tối đa 5 nước)' },
];

const SIDE_OPTIONS: { value: SidePreference; label: string; hint: string }[] = [
  { value: 'RED', label: 'Đỏ', hint: 'Đi trước' },
  { value: 'BLACK', label: 'Đen', hint: 'Đi sau — máy cầm Đỏ đi trước' },
  { value: 'RANDOM', label: 'Ngẫu nhiên', hint: 'Chọn ngẫu nhiên khi bắt đầu' },
];

const DEFAULT_CLOCK = '10+5';

const INVALID_CONFIG_MESSAGE =
  `Cấu hình không hợp lệ. Độ khó: ${DIFFICULTY_OPTIONS.map((d) => d.label).join(', ')}. ` +
  `Đồng hồ: ${TIME_CONTROL_PRESETS.map(timeControlKey).join(', ')}. ` +
  `Phe: ${SIDE_OPTIONS.map((s) => s.label).join(', ')}.`;

function errorMessage(err: unknown): string {
  return errorView(
    err,
    { message: 'Không tạo được ván với máy. Vui lòng thử lại.', action: 'retry' },
    {
      [ErrorCode.VALIDATION_FAILED]: { message: INVALID_CONFIG_MESSAGE, action: 'reenter' },
      [ErrorCode.AI_UNAVAILABLE]: {
        message: 'Máy tạm thời chưa sẵn sàng. Không tạo ván mới, vui lòng thử lại.',
        action: 'retry',
      },
      [ErrorCode.ACCESS_DENIED]: {
        message: 'Không tạo được ván với máy. Vui lòng thử lại.',
        action: 'retry',
      },
    },
  ).message;
}

/** US-33 / UC-05 (FR-28, FR-30, BR-21, AC-18): configure difficulty, clock, and side vs AI. */
export function AiSetupPage() {
  const navigate = useNavigate();
  const sessionReady = useSessionStore((s) => s.status === 'ready');
  const connected = useConnectionStore((s) => s.status === 'connected');

  const [difficulty, setDifficulty] = useState<AiDifficulty>('EASY');
  const [clock, setClock] = useState(DEFAULT_CLOCK);
  const [side, setSide] = useState<SidePreference>('RED');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const canSubmit = sessionReady && connected && !submitting;
  const selectedClock = TIME_CONTROL_PRESETS.find((p) => timeControlKey(p) === clock);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    if (!selectedClock) {
      setError(INVALID_CONFIG_MESSAGE);
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const created = await withSession(() =>
        getServices().match.createAIMatch({
          timeControl: selectedClock,
          preferredSide: side,
          difficulty,
        }),
      );
      navigate(paths.match(created.matchId));
    } catch (err) {
      setError(errorMessage(err));
      setSubmitting(false);
    }
  }

  return (
    <section className="create-room">
      <button type="button" className="create-room-back" onClick={() => navigate(paths.home)}>
        <img src="/assets/icon-arrow-left.svg" alt="" aria-hidden="true" width="10" height="10" />
        Về trang chủ
      </button>

      <header className="create-room-header">
        <h1 className="create-room-title">Chơi với máy</h1>
        <p className="create-room-lead">
          Chọn độ khó, đồng hồ và phe cầm quân để bắt đầu ván đấu với máy ngay.
        </p>
      </header>

      <form className="create-room-form" onSubmit={handleSubmit} noValidate>
        <div className="create-room-grid">
          <fieldset className="create-room-card">
            <legend className="create-room-card-title">Độ khó máy</legend>
            <p className="create-room-card-desc">
              Chọn mức độ tính toán phù hợp với trình độ của bạn
            </p>
            <div className="choice-list">
              {DIFFICULTY_OPTIONS.map((opt) => (
                <label key={opt.value} className="choice">
                  <input
                    type="radio"
                    name="difficulty"
                    value={opt.value}
                    checked={difficulty === opt.value}
                    onChange={() => setDifficulty(opt.value)}
                    disabled={submitting}
                  />
                  <span className="choice-text">
                    <span className="choice-main">{opt.label}</span>
                    <span className="choice-sub">{opt.hint}</span>
                  </span>
                  <img
                    className="choice-check"
                    src="/assets/icon-check-circle.svg"
                    alt=""
                    aria-hidden="true"
                    width="17"
                    height="17"
                  />
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="create-room-card">
            <legend className="create-room-card-title">Cấu hình thời gian ván đấu</legend>
            <p className="create-room-card-desc">
              Lựa chọn chế độ suy nghĩ phù hợp cho ván đấu với máy
            </p>
            <div className="choice-grid">
              {TIME_CONTROL_PRESETS.map((tc) => {
                const key = timeControlKey(tc);
                return (
                  <label key={key} className="choice">
                    <input
                      type="radio"
                      name="clock"
                      value={key}
                      checked={clock === key}
                      onChange={() => setClock(key)}
                      disabled={submitting}
                    />
                    <span className="choice-text">
                      <span className="choice-main">
                        {tc.initialMinutes} phút | +{tc.incrementSeconds}s
                      </span>
                      <span className="choice-sub">{CLOCK_NAMES[key]}</span>
                    </span>
                    <img
                      className="choice-check"
                      src="/assets/icon-check-circle.svg"
                      alt=""
                      aria-hidden="true"
                      width="17"
                      height="17"
                    />
                  </label>
                );
              })}
            </div>
            {selectedClock && (
              <p className="create-room-note">
                <img
                  src="/assets/icon-timer.svg"
                  alt=""
                  aria-hidden="true"
                  width="14"
                  height="16"
                />
                {clockHint(selectedClock)}
              </p>
            )}
          </fieldset>

          <fieldset className="create-room-card">
            <legend className="create-room-card-title">Phe cầm quân</legend>
            <p className="create-room-card-desc">Chọn phe bạn muốn điều khiển trong ván đấu</p>
            <div className="choice-list">
              {SIDE_OPTIONS.map((opt) => (
                <label key={opt.value} className="choice">
                  <input
                    type="radio"
                    name="side"
                    value={opt.value}
                    checked={side === opt.value}
                    onChange={() => setSide(opt.value)}
                    disabled={submitting}
                  />
                  <span
                    className={`side-dot side-dot-${opt.value.toLowerCase()}`}
                    aria-hidden="true"
                  />
                  <span className="choice-text">
                    <span className="choice-main">{opt.label}</span>
                    <span className="choice-sub">{opt.hint}</span>
                  </span>
                  <img
                    className="choice-check"
                    src="/assets/icon-check-circle.svg"
                    alt=""
                    aria-hidden="true"
                    width="17"
                    height="17"
                  />
                </label>
              ))}
            </div>
            <p className="create-room-note">
              <img src="/assets/icon-info.svg" alt="" aria-hidden="true" width="17" height="17" />
              Nếu bạn chọn Đen, máy (cầm Đỏ) sẽ đi nước đầu tiên trước khi mở lượt của bạn.
            </p>
          </fieldset>
        </div>

        <div className="create-room-actions">
          <div className="create-room-feedback" aria-live="polite">
            {error && (
              <p className="create-room-error" role="alert">
                {error}
              </p>
            )}
            {!error && !(sessionReady && connected) && (
              <p className="muted">Đang kết nối đến máy chủ…</p>
            )}
          </div>
          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={submitting}
            disabled={!canSubmit}
          >
            Bắt đầu chơi
          </Button>
        </div>
      </form>
    </section>
  );
}
