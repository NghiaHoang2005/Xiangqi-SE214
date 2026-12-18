import { Link } from 'react-router-dom';
import { paths } from '../routes';
import { PlaceholderPage } from './PlaceholderPage';

// UI text is Vietnamese (FR-25). Each placeholder names the story that replaces it.

export { HomePage } from './HomePage';
export { CreateRoomPage } from './CreateRoomPage';
export { RoomPage } from './RoomPage';
export { AiSetupPage } from './AiSetupPage';

export { MatchPage } from './MatchPage';

export { HistoryPage } from './history/HistoryPage';

export { ReplayPage } from './replay/ReplayPage';

export { LoginPage } from './auth/LoginPage';
export { ResetPasswordPage } from './auth/ResetPasswordPage';
export { RankedPage } from './RankedPage';

export { LeaderboardPage } from './leaderboard/LeaderboardPage';

export const NotFoundPage = () => (
  <section className="page">
    <h1>Không tìm thấy trang</h1>
    <p>
      Đường dẫn không tồn tại. <Link to={paths.home}>Về trang chủ</Link>
    </p>
  </section>
);

export { RegisterPage } from './auth/RegisterPage';
export { ProfilePage } from './profile/ProfilePage';
