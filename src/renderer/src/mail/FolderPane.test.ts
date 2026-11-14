// @vitest-environment jsdom
import { FluentProvider } from '@fluentui/react-components';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account, Folder } from '@shared/api';
import { lightTheme } from '../theme';
import { FolderPane } from './FolderPane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  document.body.innerHTML = '';
});

const ACCOUNTS: Account[] = [
  { id: 1, provider: 'graph', email: 'alex@mailbox.example', displayName: 'Alex' },
  { id: 2, provider: 'graph', email: 'alex@work.example', displayName: 'Alex Work' },
];

const FOLDERS: Folder[] = [
  {
    id: 10,
    accountId: 1,
    parentId: null,
    name: 'Inbox',
    role: 'inbox',
    isFavorite: true,
    totalCount: 20,
    unreadCount: 3,
  },
  {
    id: 11,
    accountId: 1,
    parentId: null,
    name: 'Sent Items',
    role: 'sent',
    isFavorite: false,
    totalCount: 5,
    unreadCount: 0,
  },
  {
    id: 20,
    accountId: 2,
    parentId: null,
    name: 'Inbox',
    role: 'inbox',
    isFavorite: true,
    totalCount: 15,
    unreadCount: 4,
  },
];

function renderPane(overrides: Partial<Parameters<typeof FolderPane>[0]> = {}): {
  container: HTMLDivElement;
  onSelectAllInboxes: ReturnType<typeof vi.fn>;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const onSelectAllInboxes = vi.fn();

  act(() => {
    root!.render(
      createElement(
        FluentProvider,
        { theme: lightTheme },
        createElement(FolderPane, {
          mailboxes: { accounts: ACCOUNTS, folders: FOLDERS },
          selectedFolderId: 10,
          selectedAllInboxes: false,
          onSelect: () => undefined,
          onSelectAllInboxes,
          selectedWebAccountId: undefined,
          onSelectWeb: () => undefined,
          syncStatus: [],
          ...overrides,
        }),
      ),
    );
  });

  return { container, onSelectAllInboxes };
}

describe('FolderPane All inboxes button', () => {
  it('appears above Favorites, sums unread counts and selects all inboxes on click', () => {
    const { container, onSelectAllInboxes } = renderPane();
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')];
    const allInboxesIndex = buttons.findIndex((button) =>
      button.textContent?.includes('All inboxes'),
    );
    const favoritesIndex = buttons.findIndex((button) => button.textContent?.includes('Favorites'));

    expect(allInboxesIndex).toBeGreaterThanOrEqual(0);
    expect(favoritesIndex).toBeGreaterThan(allInboxesIndex);
    expect(buttons[allInboxesIndex]!.textContent).toBe('All inboxes7');
    expect(buttons[allInboxesIndex]!.getAttribute('aria-current')).toBe('false');

    act(() => {
      buttons[allInboxesIndex]!.click();
    });
    expect(onSelectAllInboxes).toHaveBeenCalledTimes(1);
  });

  it('marks the button as current when selected and hides the count at zero', () => {
    const readFolders = FOLDERS.map((folder) => ({ ...folder, unreadCount: 0 }));
    const { container } = renderPane({
      mailboxes: { accounts: ACCOUNTS, folders: readFolders },
      selectedFolderId: undefined,
      selectedAllInboxes: true,
    });
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((entry) =>
      entry.textContent?.includes('All inboxes'),
    )!;
    expect(button.textContent).toBe('All inboxes');
    expect(button.getAttribute('aria-current')).toBe('true');
  });

  it('stays hidden when there are no inboxes', () => {
    const { container } = renderPane({
      mailboxes: {
        accounts: [{ id: 3, provider: 'web', email: 'web@work.example', displayName: 'Web' }],
        folders: [],
      },
      selectedFolderId: undefined,
    });
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find((entry) =>
      entry.textContent?.includes('All inboxes'),
    );
    expect(button).toBeUndefined();
  });
});
