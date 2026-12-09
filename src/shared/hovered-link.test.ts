import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIDE_DELAY, paceHoveredLink, SHOW_DELAY } from './hovered-link';

describe('paceHoveredLink', () => {
  let seen: string[];
  let pace: ReturnType<typeof paceHoveredLink>;
  beforeEach(() => {
    vi.useFakeTimers();
    seen = [];
    pace = paceHoveredLink(
      (address) => seen.push(address),
      () => seen.push('(gone)'),
    );
  });
  afterEach(() => vi.useRealTimers());

  it('shows an address once the mouse rested on the link', () => {
    pace.report('https://a.example/');
    vi.advanceTimersByTime(SHOW_DELAY - 1);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(['https://a.example/']);
  });

  it('shows nothing for a mouse that only passes over links', () => {
    pace.report('https://a.example/');
    vi.advanceTimersByTime(SHOW_DELAY - 50);
    pace.report('');
    pace.report('https://b.example/');
    vi.advanceTimersByTime(SHOW_DELAY - 50);
    pace.report('');
    vi.advanceTimersByTime(10 * SHOW_DELAY);
    expect(seen).toEqual([]);
  });

  it('changes an address that is there at once, from link to link', () => {
    pace.report('https://a.example/');
    vi.advanceTimersByTime(SHOW_DELAY);
    pace.report('');
    vi.advanceTimersByTime(HIDE_DELAY - 1);
    pace.report('https://b.example/');
    expect(seen).toEqual(['https://a.example/', 'https://b.example/']);
    vi.advanceTimersByTime(10 * HIDE_DELAY);
    expect(seen).toEqual(['https://a.example/', 'https://b.example/']);
  });

  it('takes the address away a moment after the mouse left, and waits again after that', () => {
    pace.report('https://a.example/');
    vi.advanceTimersByTime(SHOW_DELAY);
    pace.report('');
    vi.advanceTimersByTime(HIDE_DELAY - 1);
    expect(seen).toEqual(['https://a.example/']);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(['https://a.example/', '(gone)']);
    // Nothing more to take away.
    pace.report('');
    vi.advanceTimersByTime(10 * HIDE_DELAY);
    expect(seen).toHaveLength(2);

    pace.report('https://b.example/');
    expect(seen).toHaveLength(2);
    vi.advanceTimersByTime(SHOW_DELAY);
    expect(seen).toEqual(['https://a.example/', '(gone)', 'https://b.example/']);
  });

  it('does nothing after it was stopped', () => {
    pace.report('https://a.example/');
    pace.stop();
    vi.advanceTimersByTime(10 * SHOW_DELAY);
    expect(seen).toEqual([]);
  });
});
