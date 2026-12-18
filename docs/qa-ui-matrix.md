# Browser and Viewport QA-UI Test Matrix (`SCRUM-224`)

Scope: Cross-browser and responsive viewport verification across `360px` (`360×780`, mobile/touch) and `1366px` (`1366×768`, desktop) covering overflow, keyboard Tab operability and `:focus-visible` indicator outside the board (`NFR-04`, `AC-10`, `AC-14`), and non-color state feedback (`NFR-16`).

## 1. Execution Status by Target Browser

| Browser / Platform              | `1366×768` | `360×780`                                    | Execution Mode                                                                     | Status                                  |
| ------------------------------- | ---------- | -------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------- |
| Google Chrome Desktop (Windows) | Executed   | Executed (DevTools mobile + touch emulation) | Live DevTools MCP on mock preview (`main` + `SCRUM-218`, `SCRUM-220`, `SCRUM-207`) | Pass (0 doc overflow, 0 console errors) |
| Microsoft Edge Desktop          | —          | —                                            | Manual verification checklist (Section 4)                                          | Pending manual check                    |
| Chrome Android                  | —          | —                                            | Manual verification checklist (Section 4)                                          | Pending manual check                    |
| Safari iOS                      | —          | —                                            | Manual verification checklist (Section 4)                                          | Pending manual check                    |

## 2. Live Measured Route Matrix (Chrome DevTools, Mock Mode)

Every route below was checked for `document.documentElement.scrollWidth <= window.innerWidth` and DOM focusable controls (`a`, enabled `button`/`input`/`select`/`textarea`, `[tabindex]:not([tabindex="-1"])`).

| Route                                | Screen / Flow                       | `1366×768` (`sw` / `iw`) | `360×780` (`sw` / `iw`) | Focusables (`1366` / `360`) | Notes                                                                                                                                                            |
| ------------------------------------ | ----------------------------------- | ------------------------ | ----------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                                  | Home                                | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `16 / 12`                   | Decorative `.home-watermark-tr` / `.home-watermark-bl` extend past viewport inside clipped container; doc `scrollWidth` stays `360`.                             |
| `/play/ai`                           | AI Match Setup                      | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `26 / 22`                   | Clock presets, difficulty, side selection wrap cleanly with no overflow.                                                                                         |
| `/room/new`                          | Create Friend Room                  | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `23 / 19`                   | Form controls fit within `360px`.                                                                                                                                |
| `/history`                           | Match History                       | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `24 / 20`                   | Existing-screen note (`SCRUM-225` backlog): at `360px`, `.history-tabs` spans horizontally to `423px` inside its local scroll container (`sw` remains `360`).    |
| `/leaderboard`                       | Leaderboard (`SCRUM-218`)           | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `26 / 22`                   | Stacked podium and wrapped pagination fit `360px`; form column uses `✓` / `=` / `✕` symbols alongside color.                                                     |
| `/profile`                           | Profile & Elo History (`SCRUM-220`) | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `32 / 32`                   | Verified signed in (`qauimatrix2@example.com`, 10 table rows); unauthenticated visit redirects cleanly to `/login`.                                              |
| `/login`                             | Sign In                             | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `26 / 22`                   | Auth shell card fits `360px` with no horizontal scroll.                                                                                                          |
| `/register`                          | Register Account                    | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `26 / 22`                   | Tested live signup submission and redirect to `/login`.                                                                                                          |
| `/reset-password`                    | Request Reset Link (`SCRUM-207`)    | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `22 / 18`                   | Request form and recovery actions wrap cleanly on `360px`.                                                                                                       |
| `/reset-password?token=demo-invalid` | Reset Token Error (`SCRUM-207`)     | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `25 / 21`                   | `role="alert"` error banner and switch-to-request CTA fit `360px`.                                                                                               |
| `/match/:matchId`                    | Active AI Match Board               | `1351 / 1366` (Pass)     | `360 / 360` (Pass)      | `— / 46`                    | Board SVG measured `480×533px` (`right: 758px`, `bottom: 766px`) at `1366×768` and `322px` wide at `360×780`; 6 non-board action controls present outside board. |

## 3. Keyboard Focus, Console, and Non-Color Checks

- **Keyboard `Tab` & `:focus-visible` (`NFR-04`):** Verified live via `Tab` key press at both `1366×768` and `360×780` (`outline: 1.6px solid rgb(118, 0, 9)`, `outline-offset: 1.6px` computed on active focus target).
- **Non-color state indicators (`NFR-16`):** Check banners (`Chiếu!`, `Chiếu bí!`, `đang bị chiếu`), result badges (`Thắng`/`Hòa`/`Thua` + symbols `✓`/`=`/`✕` in leaderboard recent form), and `role="alert"` / `role="status"` text banners do not rely on color alone.
- **Console errors:** `0` Chrome console errors recorded across the full route sweep.

## 4. Manual Verification Checklist (Edge, Chrome Android, Safari iOS)

Run these checks on target devices/browsers before release sign-off:

- [ ] **Microsoft Edge Desktop (`1366×768`, `360×780`):** Verify board sizing at `/match/:matchId`, Tab traversal order across header + action bar, and `:focus-visible` ring visibility.
- [ ] **Chrome Android (physical device or emulator, `360×780`):**
  - [ ] Tap target spacing (≥44px touch targets) on match controls, `/leaderboard` pagination, and `/profile` period filters.
  - [ ] Virtual keyboard opening on `/login`, `/register`, `/reset-password`, and `/leaderboard` search input does not trap submit/clear controls off-screen.
  - [ ] Evaluate whether `.history-tabs` horizontal scroll strip on `/history` needs wrapping/affordance refinement (`SCRUM-225`).
- [ ] **Safari iOS (physical iPhone or Xcode Simulator):**
  - [ ] Fixed/sticky header and match panels respect `env(safe-area-inset-*)` and do not trigger iOS input auto-zoom (`font-size >= 16px` check on auth/search inputs if needed).
  - [ ] SVG board (`XiangqiBoard`, `.xiangqi-board-svg` currently sets `user-select: none` without explicit `touch-action`) and Elo sparkline (`ProfilePage`) render crisply on Retina DPR and do not cause unintended page scrolling during piece taps.
