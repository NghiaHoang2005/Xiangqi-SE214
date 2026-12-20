import { useEffect } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { features } from '../features';
import { paths } from '../routes';
import { loadAccountService } from '../services/account';
import { useAccountStore } from '../stores/account';
import { ensureSession } from '../session/bootstrap';
import { SessionBar } from '../session/SessionBar';
import { ConnectionBadge } from './ConnectionBadge';

const NAV = [
  { to: paths.home, label: 'Trang chủ', end: true },
  { to: paths.aiSetup, label: 'Chơi với máy' },
  { to: paths.ranked, label: 'Xếp hạng' },
  { to: paths.leaderboard, label: 'Bảng xếp hạng' },
  ...(features.eloHistory ? [{ to: paths.profile, label: 'Hồ sơ Elo' }] : []),
  { to: paths.history, label: 'Lịch sử' },
  { to: paths.login, label: 'Đăng nhập' },
];

/** Shell for every screen: header with navigation and connection state, then the page. */
export function AppLayout() {
  const account = useAccountStore((s) => s.account);
  const navItems = account ? NAV.filter((item) => item.to !== paths.login) : NAV;

  // UC-01: every screen needs a guest session; the socket connects once it exists.
  useEffect(() => {
    void ensureSession();
    // US-39: a remembered login comes back from its cookie; no login is simply null.
    const initial = useAccountStore.getState();
    let active = true;
    loadAccountService()
      .then((s) => s.me())
      .then((account) => {
        if (
          active &&
          account &&
          initial.account === null &&
          useAccountStore.getState() === initial
        ) {
          initial.setAccount(account);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="app">
      <header className="app-header">
        <nav aria-label="Điều hướng chính">
          {navItems.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end}>
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div className="app-header-end">
          <SessionBar />
          <ConnectionBadge />
        </div>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  );
}
