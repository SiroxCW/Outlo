// @vitest-environment jsdom
import { FluentProvider } from '@fluentui/react-components';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lightTheme } from '../theme';
import { TitleBar } from './TitleBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function renderTitleBar(onRefresh: () => void) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    root!.render(
      createElement(
        FluentProvider,
        { theme: lightTheme },
        createElement(TitleBar, {
          customFrame: true,
          dark: false,
          showSearch: true,
          search: '',
          onSearch: () => undefined,
          onRefresh,
        }),
      ),
    );
  });

  const refreshButton = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
  const rotatingIcon = () =>
    refreshButton().querySelector<HTMLSpanElement>('span[style*="rotate"]')!;

  return { refreshButton, rotatingIcon };
}

describe('TitleBar refresh button', () => {
  it('stays clickable and rotates on every press, but only triggers refresh every 5 seconds', () => {
    vi.useFakeTimers();
    const onRefresh = vi.fn();
    const { refreshButton, rotatingIcon } = renderTitleBar(onRefresh);

    expect(refreshButton().disabled).toBe(false);
    expect(rotatingIcon().style.transform).toBe('rotate(0deg)');

    act(() => {
      refreshButton().click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refreshButton().disabled).toBe(false);
    expect(rotatingIcon().style.transform).toBe('rotate(360deg)');

    // Pressing again during the 5-second window still rotates, but does not trigger onRefresh.
    act(() => {
      vi.advanceTimersByTime(2_000);
      refreshButton().click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refreshButton().disabled).toBe(false);
    expect(rotatingIcon().style.transform).toBe('rotate(720deg)');

    act(() => {
      vi.advanceTimersByTime(2_999);
      refreshButton().click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(rotatingIcon().style.transform).toBe('rotate(1080deg)');

    // Once 5 seconds have passed since the last real refresh, the next click runs it again.
    act(() => {
      vi.advanceTimersByTime(1);
      refreshButton().click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);
    expect(rotatingIcon().style.transform).toBe('rotate(1440deg)');
  });
});
