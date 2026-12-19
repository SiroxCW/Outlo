// @vitest-environment jsdom
import { FluentProvider } from '@fluentui/react-components';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Folder, MessageSummary } from '@shared/api';
import { lightTheme } from '../theme';
import { SearchResults } from './SearchResults';
import { avatarFolderIds } from './senderAvatars';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const folder = (id: number, role: Folder['role']): Folder => ({
  id,
  accountId: 1,
  parentId: null,
  name: role ?? 'Projects',
  role,
  isFavorite: false,
  totalCount: 0,
  unreadCount: 0,
});

const FOLDERS = [folder(10, 'inbox'), folder(11, 'junk'), folder(12, null)];

const message = (id: number, folderId: number, address: string): MessageSummary => ({
  id,
  accountId: 1,
  folderId,
  threadId: null,
  subject: `Offer ${id}`,
  preview: '',
  from: { name: '', address },
  to: [],
  receivedAt: 1_700_000_000_000 - id,
  isRead: true,
  isFlagged: false,
  isFocused: true,
  hasAttachments: false,
  importance: 'normal',
  isDraft: false,
  categories: [],
});

let root: Root | undefined;
let asked: string[];

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  const request = vi.fn((method: string, params: { addresses?: string[] }) => {
    if (method === 'messages.search') {
      return Promise.resolve([
        message(1, 10, 'friend@inbox.example'),
        message(2, 11, 'spammer@junk.example'),
        message(3, 12, 'colleague@folder.example'),
        message(4, 99, 'someone@unknown.example'),
      ]);
    }
    if (method === 'avatars.fetch') {
      asked.push(...(params.addresses ?? []));
      return Promise.resolve({});
    }
    return Promise.reject(new Error(`unexpected ${method}`));
  });
  (window as unknown as { outlo: unknown }).outlo = { request };
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
  delete (window as unknown as { outlo?: unknown }).outlo;
});

describe('avatarFolderIds', () => {
  it('takes every folder but junk', () => {
    expect([...avatarFolderIds(FOLDERS)].sort()).toEqual([10, 12]);
  });
});

describe('SearchResults profile pictures', () => {
  it('fetches no picture for a result in junk or in a folder the app does not know', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(
          FluentProvider,
          { theme: lightTheme },
          createElement(SearchResults, {
            query: 'offer',
            selectedId: undefined,
            folders: FOLDERS,
            showAvatars: true,
            onSelect: () => undefined,
          }),
        ),
      );
    });

    // The search waits for the typing to pause, then the rows ask for their pictures in a batch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(container.textContent).toContain('Offer 2');
    expect(asked.sort()).toEqual(['colleague@folder.example', 'friend@inbox.example']);
  });
});
