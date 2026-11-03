// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutloBridge } from '@shared/api';
import { useSettings, type Settings } from './useSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  document.body.innerHTML = '';
});

function mountSettings(initial: Record<string, string>) {
  const request = vi.fn(async (method: string) => {
    if (method === 'settings.get') return { ...initial };
    return undefined;
  });
  Object.defineProperty(window, 'outlo', {
    configurable: true,
    value: { request } as unknown as OutloBridge,
  });

  let latest: Settings | undefined;
  function Probe() {
    latest = useSettings();
    return null;
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  return {
    request,
    current: () => latest,
    async mount() {
      await act(async () => {
        root!.render(createElement(Probe));
      });
    },
  };
}

describe('useSettings', () => {
  it('replaces a setting that was already loaded from the core', async () => {
    const harness = mountSettings({ 'ui.theme': 'dark' });
    await harness.mount();

    expect(harness.current()?.get('theme', 'system')).toBe('dark');

    act(() => {
      harness.current()?.set('theme', 'light');
    });

    expect(harness.current()?.get('theme', 'system')).toBe('light');
    expect(harness.request).toHaveBeenCalledWith('settings.set', {
      key: 'ui.theme',
      value: 'light',
    });

    act(() => {
      harness.current()?.set('theme', 'dark');
    });

    expect(harness.current()?.get('theme', 'system')).toBe('dark');
  });

  it('uses the fallback until a setting is written and updates it right away', async () => {
    const harness = mountSettings({});
    await harness.mount();

    expect(harness.current()?.get('theme', 'system')).toBe('system');

    act(() => {
      harness.current()?.set('theme', 'dark');
    });

    expect(harness.current()?.get('theme', 'system')).toBe('dark');
  });
});
