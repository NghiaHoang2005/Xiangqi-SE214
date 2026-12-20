import { useEffect, useRef, useState } from 'react';
import { Button, useOptionalToast } from '../components/ui';
import { features } from '../features';
import { loadAccountService } from '../services/account';
import { useAccountStore } from '../stores/account';
import type { GuestSession } from '../services';
import { useSessionStore } from '../stores/session';
import { ensureSession } from './bootstrap';
import { NicknameDialog } from './NicknameDialog';

/** Name shown for a guest: the nickname, or "Khách" + a short, non-identifying tag. */
export function guestDisplayName(session: Pick<GuestSession, 'guestId' | 'nickname'>): string {
  return session.nickname ?? `Khách ${session.guestId.replace(/-/g, '').slice(0, 4).toUpperCase()}`;
}

/** Signed-in account (US-39): email and Elo, plus logout once the server has it. */
function AccountBar() {
  const account = useAccountStore((s) => s.account)!;
  const toast = useOptionalToast();
  const [busy, setBusy] = useState(false);

  async function logout() {
    setBusy(true);
    try {
      await (await loadAccountService()).logout();
      useAccountStore.getState().setAccount(null);
      toast?.show({ variant: 'info', message: 'Đã đăng xuất. Bạn đang chơi với tư cách Khách.' });
    } catch {
      toast?.show({ variant: 'error', message: 'Không đăng xuất được. Vui lòng thử lại.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="session-bar">
      <span className="session-bar-account" title={account.email}>
        {account.email} · {account.elo} Elo
      </span>
      {features.logout && (
        <Button variant="secondary" size="sm" onClick={() => void logout()} disabled={busy}>
          Đăng xuất
        </Button>
      )}
    </span>
  );
}

/** Header item: the signed-in account, else the guest session (loading, error + retry, name). */
export function SessionBar() {
  const { status, session } = useSessionStore();
  const signedIn = useAccountStore((s) => s.account !== null);
  const [editing, setEditing] = useState(false);
  const prompted = useRef(false);

  // First visit: offer the nickname once. It stays optional.
  useEffect(() => {
    if (session?.isNew && !prompted.current) {
      prompted.current = true;
      setEditing(true);
    }
  }, [session]);

  if (signedIn) return <AccountBar />;

  if (status === 'idle' || status === 'loading') {
    return <span className="session-bar muted">Đang tạo phiên khách…</span>;
  }

  if (status === 'error' || !session) {
    return (
      <span className="session-bar">
        <span className="session-bar-error">Không tạo được phiên khách</span>
        <Button variant="secondary" size="sm" onClick={() => void ensureSession()}>
          Thử lại
        </Button>
      </span>
    );
  }

  return (
    <span className="session-bar">
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setEditing(true)}
        aria-label={`Đổi biệt danh, hiện tại: ${guestDisplayName(session)}`}
      >
        {guestDisplayName(session)}
      </Button>
      <NicknameDialog open={editing} onClose={() => setEditing(false)} current={session.nickname} />
    </span>
  );
}
