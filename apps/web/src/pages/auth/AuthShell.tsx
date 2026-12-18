import { useState, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Dialog } from '../../components/ui';
import { paths } from '../../routes';
import {
  IconAward,
  IconBack,
  IconInfo,
  IconLogin,
  IconPerson,
  IconPersonAdd,
  IconQuote,
  IconRobot,
  IconScroll,
  IconTrophy,
} from './icons';
import './AuthShell.css';

/** Sent from register/reset-password to login, so the state banner or email is prefilled. */
export interface AuthLocationState {
  email?: string;
  registered?: boolean;
  passwordReset?: boolean;
}

const FEATURES = [
  {
    icon: <IconAward size={18} />,
    title: 'Đấu xếp hạng chuẩn Elo',
    text: 'Tranh tài cùng các kỳ thủ cùng trình độ theo thời gian thực.',
  },
  {
    icon: <IconScroll size={18} />,
    title: 'Lưu trữ & Xem lại 30 ngày',
    text: 'Xem lại kỳ phổ và tra cứu các biến thế trong ván đấu.',
  },
  {
    icon: <IconTrophy size={18} />,
    title: 'Bảng vàng danh dự',
    text: 'Hệ thống đẳng cấp chân thực, thăng hạng từ Tân thủ lên Đại sư cờ tướng.',
  },
];

/** What the project keeps and how (SRS NFR-18/19, FR-31/32), shown from the footer links. */
const POLICIES = {
  terms: {
    title: 'Điều khoản sử dụng',
    body: [
      'Cờ Tướng Online là đồ án môn học SE214, dùng cho mục đích học tập và giải trí.',
      'Mỗi tài khoản đăng ký bằng một email; không dùng phần mềm hỗ trợ khi đấu xếp hạng.',
      'Ván đấu và lịch sử được lưu 30 ngày để xem lại và tính điểm Elo.',
    ],
  },
  privacy: {
    title: 'Chính sách bảo mật',
    body: [
      'Mật khẩu được băm bằng Argon2id; máy chủ không lưu mật khẩu gốc.',
      'Phiên đăng nhập nằm trong cookie HttpOnly, Secure, SameSite; trang web không đọc được.',
      'Đăng nhập sai 5 lần trong 15 phút sẽ tạm khóa 15 phút để chống dò mật khẩu.',
    ],
  },
} as const;

const RULES_URL = 'https://vi.wikipedia.org/wiki/C%E1%BB%9D_t%C6%B0%E1%BB%9Bng';

export interface AuthShellProps {
  /** Page name for screen readers and the browser (the visible headline is shared). */
  title: string;
  /** Mobile heading and lead (Figma Mobile 07). */
  mobileTitle: string;
  mobileLead: string;
  /** "Chưa có tài khoản? Đăng ký ngay" or the other way round. */
  switchPrompt: string;
  switchLabel: string;
  switchTo: string;
  children: ReactNode;
}

/** Frame shared by /login and /register (Figma "07. Login"): brand panel, tabs, guest option. */
export function AuthShell({
  title,
  mobileTitle,
  mobileLead,
  switchPrompt,
  switchLabel,
  switchTo,
  children,
}: AuthShellProps) {
  const [policy, setPolicy] = useState<keyof typeof POLICIES | null>(null);

  return (
    <div className="auth-page">
      <header className="auth-mobile-bar">
        <Link to={paths.home} className="auth-icon-btn" aria-label="Quay về trang chủ">
          <IconBack size={22} />
        </Link>
        <span className="auth-mobile-brand">
          <span className="auth-logo" aria-hidden="true">
            帥
          </span>
          Cờ Tướng Online
        </span>
        <span className="auth-avatar" aria-hidden="true">
          <IconPerson size={18} />
        </span>
      </header>

      <h1 className="sr-only">{title}</h1>

      <div className="auth-mobile-intro">
        <span className="auth-mobile-emblem" aria-hidden="true">
          <IconRobot size={30} />
          <span>帥</span>
        </span>
        <p className="auth-mobile-title">{mobileTitle}</p>
        <p className="auth-mobile-lead">{mobileLead}</p>
      </div>

      <div className="auth-card">
        <aside className="auth-brand" aria-label="Giới thiệu">
          <span className="auth-watermark is-1" aria-hidden="true">
            帥
          </span>
          <span className="auth-watermark is-2" aria-hidden="true">
            馬
          </span>
          <span className="auth-watermark is-3" aria-hidden="true">
            車
          </span>
          <span className="auth-watermark is-4" aria-hidden="true">
            相
          </span>
          <span className="auth-eyebrow">
            <span aria-hidden="true" className="auth-eyebrow-dot" />
            Đấu trường kỳ nghệ trực tuyến
          </span>
          <p className="auth-headline">Gia nhập đấu trường Cờ Tướng đỉnh cao</p>
          <p className="auth-lead">
            Đăng nhập tài khoản để tham gia Đấu xếp hạng Elo, lưu trữ lịch sử ván cờ và vinh danh
            trên Bảng vàng danh dự.
          </p>
          <ul className="auth-features">
            {FEATURES.map((f) => (
              <li key={f.title}>
                <span className="auth-feature-icon" aria-hidden="true">
                  {f.icon}
                </span>
                <span>
                  <strong>{f.title}</strong>
                  <span>{f.text}</span>
                </span>
              </li>
            ))}
          </ul>
          <blockquote className="auth-quote">
            <IconQuote size={18} />
            <span>« Cờ như cuộc đời, mỗi nước đi đều cần bản lĩnh và sự trầm tĩnh »</span>
          </blockquote>
        </aside>

        <section className="auth-panel">
          <div className="auth-panel-body">
            <div className="auth-form-card">
              <nav className="auth-tabs" aria-label="Đăng nhập hoặc đăng ký">
                <NavLink to={paths.login} className="auth-tab">
                  <IconLogin size={18} /> Đăng nhập
                </NavLink>
                <NavLink to={paths.register} className="auth-tab">
                  <IconPersonAdd size={18} />
                  <span className="is-desktop-inline">Đăng ký tài khoản</span>
                  <span className="is-mobile-inline">Đăng ký</span>
                </NavLink>
              </nav>

              <div className="auth-form-box">{children}</div>
            </div>

            <div className="auth-or" aria-hidden="true">
              <span>Hoặc</span>
            </div>
            <Link to={paths.home} className="auth-guest">
              <span className="auth-guest-icon is-desktop-grid" aria-hidden="true">
                <IconPerson size={14} />
              </span>
              <span className="is-mobile-inline auth-guest-robot" aria-hidden="true">
                <IconRobot size={22} />
              </span>
              Chơi ngay với tư cách Khách
              <span className="auth-free is-desktop-inline">Miễn phí</span>
            </Link>
            <p className="auth-guest-note">
              <span className="is-desktop-inline" aria-hidden="true">
                <IconInfo size={13} />
              </span>
              <span className="is-desktop-inline">
                Tài khoản Khách chỉ hỗ trợ phòng tập luyện và không tích lũy điểm Elo.
              </span>
              <span className="is-mobile-inline">
                Tài khoản Khách không tích lũy điểm xếp hạng Elo.
              </span>
            </p>
          </div>

          <footer className="auth-panel-foot">
            <p className="auth-switch">
              {switchPrompt}{' '}
              <Link to={switchTo} className="auth-switch-link">
                {switchLabel}
              </Link>
            </p>
            <nav className="auth-legal" aria-label="Thông tin">
              <button type="button" onClick={() => setPolicy('terms')}>
                Điều khoản
              </button>
              <span aria-hidden="true">•</span>
              <button type="button" onClick={() => setPolicy('privacy')}>
                Bảo mật
              </button>
              <span aria-hidden="true">•</span>
              <a href={RULES_URL} target="_blank" rel="noreferrer">
                Luật Cờ Tướng
              </a>
            </nav>
          </footer>
        </section>
      </div>

      <Dialog
        open={policy !== null}
        onClose={() => setPolicy(null)}
        title={policy ? POLICIES[policy].title : ''}
      >
        {policy && (
          <ul className="auth-policy">
            {POLICIES[policy].body.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </Dialog>
    </div>
  );
}
