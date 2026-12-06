// @vitest-environment jsdom
import { FluentProvider } from '@fluentui/react-components';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ListEntry } from '@shared/api';
import { lightTheme } from '../theme';
import { MessageRow } from './MessageRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  document.body.innerHTML = '';
});

const ENTRY: ListEntry = {
  id: 1,
  accountId: 1,
  folderId: 10,
  threadId: null,
  subject: 'Quarterly report',
  preview: 'Please take a look.',
  from: { name: 'Anna Berg', address: 'anna@bluepeak.example' },
  to: [{ name: 'Alex Morgan', address: 'alex@work.example' }],
  receivedAt: 1_700_000_000_000,
  isRead: true,
  isFlagged: false,
  isFocused: true,
  hasAttachments: false,
  importance: 'normal',
  isDraft: false,
  categories: [],
};

function renderRow(showAvatar?: boolean) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    root!.render(
      createElement(
        FluentProvider,
        { theme: lightTheme },
        createElement(MessageRow, {
          message: ENTRY,
          selected: false,
          showRecipient: false,
          showAvatar,
          now: new Date(1_700_000_000_000),
          onSelect: () => undefined,
        }),
      ),
    );
  });
  return container;
}

describe('MessageRow profile pictures', () => {
  it('hides the avatar by default and shows it when enabled', () => {
    const off = renderRow();
    expect(off.querySelector('.fui-Avatar')).toBeNull();

    act(() => root!.unmount());
    root = undefined;
    document.body.innerHTML = '';

    const on = renderRow(true);
    const avatar = on.querySelector('.fui-Avatar');
    expect(avatar).not.toBeNull();
    expect(avatar?.textContent).toBe('AB');
  });
});
