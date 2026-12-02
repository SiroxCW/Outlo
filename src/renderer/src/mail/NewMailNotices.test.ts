// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, CoreEvent, DesktopNotice, MessageSummary, NotifyChoice } from '@shared/api';
import {
  GATHER_MS,
  MAX_SINGLE_NOTICES,
  noticesFor,
  useNewMailNotices,
  webNoticeFor,
} from './NewMailNotices';

const chime = vi.hoisted(() => ({ played: 0 }));
vi.mock('./chime', () => ({ playChime: () => chime.played++ }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let nextId = 1;
function mail(fields: Partial<MessageSummary> = {}): MessageSummary {
  const id = nextId++;
  return {
    id,
    accountId: 1,
    folderId: 10,
    threadId: null,
    subject: `Subject ${id}`,
    preview: `Preview ${id}`,
    from: { name: `Sender ${id}`, address: `sender${id}@x.example` },
    to: [],
    receivedAt: id * 1000,
    isRead: false,
    isFlagged: false,
    isFocused: true,
    hasAttachments: false,
    importance: 'normal',
    isDraft: false,
    categories: [],
    ...fields,
  };
}

describe('notices for new mail', () => {
  it('names the sender and shows subject and text, the newest last so it ends up on top', () => {
    const older = mail();
    const newer = mail();
    expect(noticesFor([newer, older], 'focused')).toEqual([
      {
        title: older.from.name,
        body: `${older.subject}\n${older.preview}`,
        target: { messageId: older.id },
      },
      {
        title: newer.from.name,
        body: `${newer.subject}\n${newer.preview}`,
        target: { messageId: newer.id },
      },
    ]);
  });

  it('announces what the user chose: Focused only, Focused and Other, or nothing', () => {
    const focused = mail();
    const other = mail({ isFocused: false });
    const read = mail({ isRead: true });
    const ids = (choice: NotifyChoice) =>
      noticesFor([focused, other, read], choice).map((notice) => notice.target);
    expect(ids('focused')).toEqual([{ messageId: focused.id }]);
    expect(ids('all')).toEqual([{ messageId: focused.id }, { messageId: other.id }]);
    expect(ids('off')).toEqual([]);
  });

  it('falls back to the address, and names what has no subject or sender', () => {
    const byAddress = mail({ from: { name: '', address: 'only@x.example' }, preview: '' });
    const nobody = mail({ from: { name: '', address: '' }, subject: '' });
    const [first, second] = noticesFor([byAddress, nobody], 'all');
    expect(first).toMatchObject({ title: 'only@x.example', body: byAddress.subject });
    expect(second).toMatchObject({
      title: 'Unknown sender',
      body: `(No subject)\n${nobody.preview}`,
    });
    const long = mail({ preview: 'y'.repeat(1000) });
    expect(noticesFor([long], 'all')[0]!.body).toHaveLength(long.subject.length + 1 + 200);
  });

  it('counts many messages in one notice that opens the inbox of the newest', () => {
    const many = Array.from({ length: MAX_SINGLE_NOTICES + 1 }, (_, index) =>
      mail({ accountId: index === MAX_SINGLE_NOTICES ? 2 : 1 }),
    );
    const newest = many.at(-1)!;
    expect(noticesFor(many, 'all')).toEqual([
      {
        title: `${many.length} new messages`,
        body: many
          .slice(-MAX_SINGLE_NOTICES)
          .reverse()
          .map((entry) => `${entry.from.name}: ${entry.subject}`)
          .join('\n'),
        target: { accountId: newest.accountId },
      },
    ]);
    expect(noticesFor(many.slice(0, MAX_SINGLE_NOTICES), 'all')).toHaveLength(MAX_SINGLE_NOTICES);
  });
});

describe('notices for Outlook on the web', () => {
  it('names the account, as Outlook does not tell what came, and opens it', () => {
    const account: Account = {
      id: 4,
      provider: 'web',
      email: 'ada@outlook.com',
      displayName: 'Ada',
    };
    expect(webNoticeFor(account)).toEqual({
      title: 'New mail',
      body: 'ada@outlook.com',
      target: { accountId: 4 },
    });
  });
});

const ACCOUNTS: Account[] = [
  { id: 1, provider: 'graph', email: 'mail@x.example', displayName: 'Mail' },
  { id: 2, provider: 'web', email: 'web@x.example', displayName: 'Web' },
];

describe('the hook', () => {
  let root: Root | undefined;
  let listener: ((event: CoreEvent) => void) | undefined;
  let webListener: ((accountId: number) => void) | undefined;
  let quiet = false;
  const show = vi.fn<(notices: DesktopNotice[]) => Promise<{ quiet: boolean }>>(async () => ({
    quiet,
  }));

  beforeEach(() => {
    vi.useFakeTimers();
    chime.played = 0;
    quiet = false;
    show.mockClear();
    window.outlo = {
      subscribe: (next: (event: CoreEvent) => void) => {
        listener = next;
        return () => (listener = undefined);
      },
      notifications: { show, onOpen: () => () => {} },
      request: async (method: string) => (method === 'accounts.list' ? ACCOUNTS : undefined),
      web: {
        onNewMail: (next: (accountId: number) => void) => {
          webListener = next;
          return () => (webListener = undefined);
        },
      },
    } as unknown as typeof window.outlo;
  });
  afterEach(() => {
    if (root) act(() => root!.unmount());
    root = undefined;
    vi.useRealTimers();
  });

  // One component, so a second render changes its choice instead of starting a new one.
  function Notices({ choice, sound }: { choice: NotifyChoice; sound: boolean }) {
    useNewMailNotices(choice, sound);
    return null;
  }
  function render(choice: NotifyChoice, sound: boolean) {
    root ??= createRoot(document.createElement('div'));
    act(() => root!.render(createElement(Notices, { choice, sound })));
  }
  const arrive = (...messages: MessageSummary[]) =>
    listener!({ type: 'mail.arrived', payload: { messages } });

  it('gathers the pages of one check into one batch, with one chime', async () => {
    render('all', true);
    arrive(mail());
    await vi.advanceTimersByTimeAsync(GATHER_MS - 1);
    arrive(mail(), mail());
    expect(show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show.mock.calls[0]![0]).toHaveLength(3);
    expect(chime.played).toBe(1);

    // Other events are no news.
    listener!({ type: 'folders.changed', payload: undefined });
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(show).toHaveBeenCalledTimes(1);
  });

  it('plays no chime when the user turned it off or the desktop is set not to disturb', async () => {
    render('all', false);
    arrive(mail());
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(show).toHaveBeenCalledTimes(1);
    expect(chime.played).toBe(0);

    render('all', true);
    quiet = true;
    arrive(mail());
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(show).toHaveBeenCalledTimes(2);
    expect(chime.played).toBe(0);
  });

  it('shows nothing and stays silent for mail the user chose not to hear about', async () => {
    render('focused', true);
    arrive(mail({ isFocused: false }));
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    // The choice counts as it is when the batch is announced.
    render('off', true);
    arrive(mail());
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(show).not.toHaveBeenCalled();
    expect(chime.played).toBe(0);
  });

  it('announces new mail of Outlook on the web for both choices, with the chime', async () => {
    render('focused', true);
    webListener!(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(show.mock.calls).toEqual([
      [[{ title: 'New mail', body: 'web@x.example', target: { accountId: 2 } }]],
    ]);
    expect(chime.played).toBe(1);

    render('all', false);
    webListener!(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(show).toHaveBeenCalledTimes(2);
    expect(chime.played).toBe(1);
  });

  it('announces nothing of Outlook on the web when off, or for an account not in web mode', async () => {
    render('off', true);
    webListener!(2);
    await vi.advanceTimersByTimeAsync(0);
    render('all', true);
    webListener!(1);
    webListener!(99);
    await vi.advanceTimersByTimeAsync(0);
    expect(show).not.toHaveBeenCalled();
    expect(chime.played).toBe(0);
  });

  it('stops listening when it is gone', async () => {
    render('all', true);
    arrive(mail());
    act(() => root!.unmount());
    root = undefined;
    await vi.advanceTimersByTimeAsync(GATHER_MS);
    expect(show).not.toHaveBeenCalled();
    expect(listener).toBeUndefined();
    expect(webListener).toBeUndefined();
  });
});
