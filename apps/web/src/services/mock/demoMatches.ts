import {
  createInitialPosition,
  generateLegalMoves,
  getPiece,
  setPiece,
  type Board,
} from '@xiangqi/rules';
import {
  indexToSquare,
  type AiDifficulty,
  type ClockState,
  type EndReason,
  type GameMode,
  type Piece,
  type Side,
  type Square,
  type TimeControl,
} from '@xiangqi/shared';

/**
 * Finished demo matches for the mock history and replay screens. Set this shared-storage key
 * to "1" (`localStorage.setItem('xq.mock.demoHistory', '1')`) to give the current guest 48
 * matches over the last 30 days. Moves are legal (Rules Engine), and the same guest always
 * gets the same matches, so the history list and the replay agree.
 */
/** Same shapes as the history contract, kept local so this file builds without it. */
export type DemoOutcome = 'WIN' | 'DRAW' | 'LOSS';
export interface DemoOpponent {
  kind: 'HUMAN' | 'AI';
  name: string;
  rating: number | null;
  aiDifficulty: AiDifficulty | null;
  aiApproxRating: number | null;
}

export const MOCK_DEMO_HISTORY_KEY = 'xq.mock.demoHistory';
export const DEMO_MATCH_COUNT = 48;

export interface DemoMove {
  from: Square;
  to: Square;
  side: Side;
  capture: Piece | null;
  /** Both clocks right after this move. */
  clocks: ClockState;
}

export interface DemoMatch {
  matchId: string;
  mode: GameMode;
  timeControl: TimeControl;
  mySide: Side;
  opponent: DemoOpponent;
  outcome: DemoOutcome;
  endReason: EndReason;
  eloDelta: number | null;
  /** Elo of this player before the match; null outside ranked. */
  myRating: number | null;
  opening: string;
  moves: DemoMove[];
  startedAt: number;
  endedAt: number;
}

const HUMANS = ['TranHaoNam', 'NguyenVanA', 'KyThuHaNoi', 'LeMinhTuan', 'PhamThuHa', 'DoQuangVinh'];
const OPENINGS = [
  'Pháo Đầu',
  'Thuận Pháo Đối Trận',
  'Bình Phong Mã',
  'Tiên Nhân Chỉ Lộ',
  'Phi Tượng',
];
const AI_LEVEL: Record<AiDifficulty, { approx: number }> = {
  EASY: { approx: 1200 },
  MEDIUM: { approx: 1600 },
  HARD: { approx: 2000 },
};
const DAY_MS = 24 * 60 * 60 * 1000;

/** Small deterministic PRNG (mulberry32) so a guest always sees the same demo data. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function uuidFrom(random: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

function playRandomGame(random: () => number, plies: number, tc: TimeControl): DemoMove[] {
  let board: Board = createInitialPosition().board;
  let side: Side = 'RED';
  const clocks: ClockState = {
    redMs: tc.initialMinutes * 60_000,
    blackMs: tc.initialMinutes * 60_000,
  };
  const moves: DemoMove[] = [];
  for (let ply = 0; ply < plies; ply++) {
    const options: { from: Square; to: Square }[] = [];
    board.forEach((piece, index) => {
      if (piece?.side !== side) return;
      const from = indexToSquare(index);
      for (const to of generateLegalMoves(board, from)) options.push({ from, to });
    });
    if (options.length === 0) break;
    // Prefer captures a little so the games look like games.
    const captures = options.filter((m) => getPiece(board, m.to));
    const pool = captures.length > 0 && random() < 0.4 ? captures : options;
    const move = pool[Math.floor(random() * pool.length)]!;
    const capture = getPiece(board, move.to);
    board = setPiece(setPiece(board, move.from, null), move.to, getPiece(board, move.from));
    const key = side === 'RED' ? 'redMs' : 'blackMs';
    clocks[key] = Math.max(1_000, clocks[key] - Math.floor(3_000 + random() * 20_000));
    clocks[key] += tc.incrementSeconds * 1000;
    moves.push({ ...move, side, capture: capture ? { ...capture } : null, clocks: { ...clocks } });
    side = side === 'RED' ? 'BLACK' : 'RED';
  }
  return moves;
}

/** The demo matches of one guest, newest first, ending before `now`. */
export function demoMatches(guestId: string, now: number): DemoMatch[] {
  const random = rng(hash(guestId));
  const modes: GameMode[] = ['PVP_RANKED', 'PVP', 'PVE', 'PVP_RANKED'];
  const outcomes: DemoOutcome[] = ['WIN', 'LOSS', 'DRAW', 'WIN', 'WIN', 'LOSS', 'WIN'];
  const difficulties: AiDifficulty[] = ['EASY', 'MEDIUM', 'HARD'];
  let rating = 1200;
  let endedAt = now - Math.floor(DAY_MS / 3);
  const matches: DemoMatch[] = [];
  for (let i = 0; i < DEMO_MATCH_COUNT; i++) {
    const mode = modes[i % modes.length]!;
    const tc: TimeControl =
      mode === 'PVP_RANKED'
        ? { initialMinutes: 10, incrementSeconds: 5 }
        : { initialMinutes: random() < 0.5 ? 10 : 15, incrementSeconds: random() < 0.5 ? 0 : 5 };
    const outcome = outcomes[Math.floor(random() * outcomes.length)]!;
    const mySide: Side = random() < 0.6 ? 'RED' : 'BLACK';
    const difficulty = difficulties[i % difficulties.length]!;
    const opponent: DemoOpponent =
      mode === 'PVE'
        ? {
            kind: 'AI',
            name: 'AI Master',
            rating: null,
            aiDifficulty: difficulty,
            aiApproxRating: AI_LEVEL[difficulty].approx,
          }
        : {
            kind: 'HUMAN',
            name: HUMANS[Math.floor(random() * HUMANS.length)]!,
            rating: mode === 'PVP_RANKED' ? 1150 + Math.floor(random() * 200) : null,
            aiDifficulty: null,
            aiApproxRating: null,
          };
    const eloDelta =
      mode === 'PVP_RANKED'
        ? (outcome === 'WIN' ? 12 : outcome === 'LOSS' ? -12 : 0) + Math.floor(random() * 7) - 3
        : null;
    const endReason: EndReason =
      outcome === 'DRAW' ? 'DRAW_AGREEMENT' : (['RESIGN', 'TIMEOUT', 'RESIGN'] as const)[i % 3]!;
    const moves = playRandomGame(random, 30 + Math.floor(random() * 40), tc);
    const durationMs = moves.length * (8_000 + Math.floor(random() * 15_000));
    matches.push({
      matchId: uuidFrom(random),
      mode,
      timeControl: tc,
      mySide,
      opponent,
      outcome,
      endReason,
      eloDelta: eloDelta === null ? null : eloDelta === 0 && outcome !== 'DRAW' ? 1 : eloDelta,
      myRating: mode === 'PVP_RANKED' ? rating : null,
      opening: OPENINGS[Math.floor(random() * OPENINGS.length)]!,
      moves,
      startedAt: endedAt - durationMs,
      endedAt,
    });
    if (eloDelta !== null) rating -= eloDelta; // walking back in time
    endedAt -= Math.floor((DAY_MS * 27) / DEMO_MATCH_COUNT) + Math.floor(random() * 3_600_000);
  }
  return matches;
}

/**
 * The demo matches of one guest as of `now`: anchored to the start of that day, so every
 * screen (history list, replay) gets the very same matches all day long.
 */
export function demoMatchesOn(guestId: string, now: number): DemoMatch[] {
  return demoMatches(guestId, Math.floor(now / DAY_MS) * DAY_MS);
}
