// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HIDE_DELAY, SHOW_DELAY } from '@shared/hovered-link';
import { hoveredLinkBubble } from './hovered-link';

const bubbles = () => [...document.querySelectorAll<HTMLElement>('outlo-hovered-link')];

describe('hoveredLinkBubble', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    for (const bubble of bubbles()) bubble.remove();
  });

  it('fades the address in once the mouse rested on a link, and out after it left', () => {
    const show = hoveredLinkBubble(document);
    show('');
    show('https://example.com/path');
    expect(bubbles()).toHaveLength(0);
    vi.advanceTimersByTime(SHOW_DELAY);
    const [bubble] = bubbles();
    expect(bubble!.style.opacity).toBe('1');
    expect(bubble!.style.transition).toContain('opacity');
    expect(bubble!.getAttribute('aria-hidden')).toBe('true');
    // The page reads nothing of it.
    expect(bubble!.shadowRoot).toBeNull();
    expect(bubble!.textContent).toBe('');

    show('');
    expect(bubble!.style.opacity).toBe('1');
    vi.advanceTimersByTime(HIDE_DELAY);
    expect(bubble!.style.opacity).toBe('0');
    show('https://example.org/');
    vi.advanceTimersByTime(SHOW_DELAY);
    expect(bubbles()).toEqual([bubble]);
    expect(bubble!.style.opacity).toBe('1');
  });

  it('comes back after the page took it out', () => {
    const show = hoveredLinkBubble(document);
    show('https://example.com/');
    vi.advanceTimersByTime(SHOW_DELAY);
    const [bubble] = bubbles();
    bubble!.remove();
    show('');
    vi.advanceTimersByTime(HIDE_DELAY);
    expect(bubbles()).toHaveLength(0);
    show('https://example.com/again');
    vi.advanceTimersByTime(SHOW_DELAY);
    expect(bubbles()).toEqual([bubble]);
    expect(bubble!.style.opacity).toBe('1');
  });
});
