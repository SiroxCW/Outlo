// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchBadge } from './web-badge';

// jsdom has no badges, so each test gives the page those of a browser.
const prototype = Navigator.prototype as unknown as Record<string, unknown>;
const page = navigator;
const browserBadge = vi.fn(() => Promise.resolve());

beforeEach(() => {
  browserBadge.mockClear();
  prototype.setAppBadge = browserBadge;
  prototype.clearAppBadge = browserBadge;
});

afterEach(() => {
  delete prototype.setAppBadge;
  delete prototype.clearAppBadge;
});

describe('the badge of Outlook on the web', () => {
  it('reports a dot, a count and taking the badge away, and keeps the badge of the app', async () => {
    const report = vi.fn();
    watchBadge(report);
    await expect(page.setAppBadge()).resolves.toBeUndefined();
    await page.setAppBadge(3);
    await page.setAppBadge(2.7);
    await page.setAppBadge(0);
    await page.clearAppBadge();
    expect(report.mock.calls).toEqual([[null], [3], [2], [0], [0]]);
    expect(browserBadge).not.toHaveBeenCalled();
  });

  it('refuses a count that is none, as the browser does', async () => {
    const report = vi.fn();
    watchBadge(report);
    for (const wrong of [-1, NaN, Infinity, 'many' as unknown as number]) {
      await expect(page.setAppBadge(wrong)).rejects.toThrow(TypeError);
    }
    expect(report).not.toHaveBeenCalled();
  });

  it('leaves a page without badges alone', () => {
    delete prototype.setAppBadge;
    delete prototype.clearAppBadge;
    expect(() => watchBadge(vi.fn())).not.toThrow();
    expect('setAppBadge' in navigator).toBe(false);
    expect('clearAppBadge' in navigator).toBe(false);
  });
});
