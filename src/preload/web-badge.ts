// Outlook on the web marks new mail on the badge of an installed web app: a dot, or a count.
// It cannot notify from inside the app, as Electron has no push service, so the app announces
// the new mail itself. The badge of the app stays the app's: the page's own changes nothing.
// Runs in the page itself: it is passed as source, so it uses nothing from outside.
export function watchBadge(report: (count: number | null) => void): void {
  const badge = Navigator.prototype as Navigator & {
    setAppBadge?: (count?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  if (typeof badge.setAppBadge !== 'function') return;
  // As in the standard: no count is a dot, 0 takes the badge away.
  badge.setAppBadge = function (count?: number) {
    if (count === undefined) {
      report(null);
      return Promise.resolve();
    }
    const whole = Math.trunc(Number(count));
    if (!Number.isSafeInteger(whole) || whole < 0) {
      return Promise.reject(new TypeError('The badge needs a count of zero or more'));
    }
    report(whole);
    return Promise.resolve();
  };
  badge.clearAppBadge = function () {
    report(0);
    return Promise.resolve();
  };
}
