import { describe, expect, it } from 'vitest';
import { eloWindowAt } from './ranked';

describe('eloWindowAt', () => {
  it('starts at ±200, widens by +50 every 10s, and caps at ±400 (BR-30)', () => {
    expect(eloWindowAt(-5)).toBe(200);
    expect(eloWindowAt(0)).toBe(200);
    expect(eloWindowAt(9)).toBe(200);
    expect(eloWindowAt(10)).toBe(250);
    expect(eloWindowAt(20)).toBe(300);
    expect(eloWindowAt(30)).toBe(350);
    expect(eloWindowAt(40)).toBe(400);
    expect(eloWindowAt(120)).toBe(400);
  });
});
