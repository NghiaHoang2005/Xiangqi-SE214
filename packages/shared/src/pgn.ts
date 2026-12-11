import type { Square } from './board';
import type { Side } from './constants';

export interface IccsPgnMove {
  from: Square;
  to: Square;
  side: Side;
}

export interface IccsPgnGame {
  event: string;
  date: string;
  red: string;
  black: string;
  result: '1-0' | '0-1' | '1/2-1/2';
  moves: IccsPgnMove[];
}

const square = (s: Square) => `${'abcdefghi'[s.file]}${s.rank}`;
const tag = (value: string) => value.replace(/[\\"]/g, (c) => `\\${c}`);

/** PGN tags and ICCS moves shared by history export and match replay. */
export function toIccsPgn(games: readonly IccsPgnGame[]): string {
  return games
    .map(({ event, date, red, black, result, moves }) => {
      let number = 1;
      let previous: Side | null = null;
      const body = moves
        .map((move, i) => {
          if (move.side === 'RED' && previous === 'BLACK') number++;
          const prefix = move.side === 'RED' ? `${number}. ` : i === 0 ? `${number}... ` : '';
          previous = move.side;
          return `${prefix}${square(move.from)}${square(move.to)}`;
        })
        .join(' ');
      return [
        '[Game "Chinese Chess"]',
        `[Event "${tag(event)}"]`,
        `[Date "${date.slice(0, 10).replace(/-/g, '.')}"]`,
        `[Red "${tag(red)}"]`,
        `[Black "${tag(black)}"]`,
        `[Result "${result}"]`,
        '[Format "ICCS"]',
        '',
        `${body} ${result}`,
      ].join('\n');
    })
    .join('\n\n');
}
