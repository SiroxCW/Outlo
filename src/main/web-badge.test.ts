import { describe, expect, it } from 'vitest';
import { isBadge, NO_BADGE, readBadge, SAME_NEWS_MS, type BadgeState } from './web-badge';

// The badges one after the other, and which of them were new mail.
function follow(badges: [number | null, number][]): boolean[] {
  let state: BadgeState = NO_BADGE;
  return badges.map(([badge, at]) => {
    const read = readBadge(state, badge, at);
    state = read.state;
    return read.newMail;
  });
}

describe('the badge of Outlook on the web', () => {
  it('takes a dot for new mail, once for what comes at the same time', () => {
    expect(
      follow([
        [null, 1000],
        [null, 1000],
        [null, 1000 + SAME_NEWS_MS - 1],
        [null, 1000 + SAME_NEWS_MS],
      ]),
    ).toEqual([true, false, false, true]);
  });

  it('takes a growing count for new mail, not one that shrinks or stays', () => {
    const later = (step: number) => step * SAME_NEWS_MS;
    expect(
      follow([
        [2, later(1)],
        [2, later(2)],
        [1, later(3)],
        [3, later(4)],
        [0, later(5)],
        [1, later(6)],
      ]),
    ).toEqual([true, false, false, true, false, true]);
  });

  it('keeps the count of what came too soon to announce again', () => {
    expect(
      follow([
        [1, 0],
        [2, 1],
        [2, SAME_NEWS_MS],
      ]),
    ).toEqual([true, false, false]);
  });

  it('keeps the count across a dot', () => {
    expect(
      follow([
        [3, 0],
        [null, SAME_NEWS_MS],
        [3, 2 * SAME_NEWS_MS],
      ]),
    ).toEqual([true, true, false]);
  });

  it('knows a badge from anything else the page sends', () => {
    expect([null, 0, 4].every(isBadge)).toBe(true);
    expect([undefined, -1, 1.5, NaN, '2', {}].some(isBadge)).toBe(false);
  });
});
