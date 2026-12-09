// @vitest-environment jsdom
import { FluentProvider } from '@fluentui/react-components';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message, MessageSummary } from '@shared/api';
import { lightTheme } from '../theme';
import { ConversationPane } from './ConversationPane';
import { ReadingPane } from './ReadingPane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  document.body.innerHTML = '';
});

const MESSAGE: Message = {
  id: 1,
  accountId: 1,
  folderId: 10,
  threadId: null,
  subject: 'Quarterly report',
  preview: 'Please take a look.',
  from: { name: 'Anna Berg', address: 'anna@bluepeak.example' },
  to: [
    { name: 'Alex Morgan', address: 'alex@work.example' },
    { name: 'Ben Dorn', address: 'ben@bluepeak.example' },
  ],
  cc: [{ name: 'Alex Morgan', address: 'alex@mailbox.example' }],
  receivedAt: 1_700_000_000_000,
  isRead: true,
  isFlagged: false,
  isFocused: true,
  hasAttachments: false,
  importance: 'normal',
  isDraft: false,
  categories: [],
  body: null,
  attachments: [],
  inlineImages: [],
};

function renderReading(ownAddresses?: ReadonlySet<string>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  act(() => {
    root!.render(
      createElement(
        FluentProvider,
        { theme: lightTheme },
        createElement(ReadingPane, {
          open: { message: MESSAGE, textState: 'ready', retryText: () => undefined },
          dark: false,
          senders: [],
          ownAddresses,
          onRespond: () => undefined,
          onClosed: () => undefined,
          onMoved: () => undefined,
        }),
      ),
    );
  });

  return container.textContent ?? '';
}

describe('ReadingPane own email display', () => {
  it('shows own email next to own name in To and Cc in all inboxes mode', () => {
    const text = renderReading(new Set(['alex@work.example', 'alex@mailbox.example']));
    expect(text).toContain('To: Alex Morgan (alex@work.example); Ben Dorn');
    expect(text).toContain('Cc: Alex Morgan (alex@mailbox.example)');
  });

  it('shows only names in To and Cc outside all inboxes mode', () => {
    const text = renderReading(undefined);
    expect(text).toContain('To: Alex Morgan; Ben Dorn');
    expect(text).toContain('Cc: Alex Morgan');
    expect(text).not.toContain('Alex Morgan (alex@work.example)');
  });
});

describe('ConversationPane own email display', () => {
  const sentReply: MessageSummary = {
    ...MESSAGE,
    id: 2,
    folderId: 11,
    threadId: 5,
    from: { name: 'Alex Morgan', address: 'alex@work.example' },
    to: [{ name: 'Anna Berg', address: 'anna@bluepeak.example' }],
    preview: 'Looks good.',
  };

  async function renderConversation(ownAddresses?: ReadonlySet<string>) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    const conversation: MessageSummary[] = [sentReply, { ...MESSAGE, threadId: 5 }];
    (window as unknown as { outlo: unknown }).outlo = {
      request: vi.fn().mockResolvedValue(conversation),
      subscribe: () => () => undefined,
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        createElement(
          FluentProvider,
          { theme: lightTheme },
          createElement(ConversationPane, {
            selected: {
              message: { ...MESSAGE, threadId: 5 },
              textState: 'ready',
              retryText: () => undefined,
            },
            dark: false,
            listFolderId: 10,
            folderNames: new Map([
              [10, 'Inbox'],
              [11, 'Sent Items'],
            ]),
            senders: [],
            ownAddresses,
            onRespond: () => undefined,
            onClosed: () => undefined,
            onMoved: () => undefined,
          }),
        ),
      );
      await Promise.resolve();
    });

    return container.textContent ?? '';
  }

  it('shows own email next to own name on folded sent messages in all inboxes mode', async () => {
    const text = await renderConversation(new Set(['alex@work.example', 'alex@mailbox.example']));
    expect(text).toContain('Alex Morgan (alex@work.example)');
    expect(text).toContain('To: Alex Morgan (alex@work.example); Ben Dorn');
  });

  it('shows only own name on folded sent messages outside all inboxes mode', async () => {
    const text = await renderConversation(undefined);
    expect(text).toContain('Alex Morgan');
    expect(text).not.toContain('Alex Morgan (alex@work.example)');
  });
});
