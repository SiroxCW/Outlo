// What the badge of Outlook on the web said last, and when the app last announced new mail.
export interface BadgeState {
  count: number;
  announcedAt: number;
}

export const NO_BADGE: BadgeState = { count: 0, announcedAt: -Infinity };

// Outlook may set its badge more than once for one mail. What comes this soon after an
// announcement is the same news.
export const SAME_NEWS_MS = 5000;

export const isBadge = (value: unknown): value is number | null =>
  value === null || (Number.isSafeInteger(value) && (value as number) >= 0);

// Whether a badge tells of new mail: a dot always does, a count when it grows. 0 takes the
// badge away.
export function readBadge(
  state: BadgeState,
  badge: number | null,
  now: number,
): { state: BadgeState; newMail: boolean } {
  const grew = badge === null || badge > state.count;
  const newMail = grew && now - state.announcedAt >= SAME_NEWS_MS;
  return {
    state: { count: badge ?? state.count, announcedAt: newMail ? now : state.announcedAt },
    newMail,
  };
}
