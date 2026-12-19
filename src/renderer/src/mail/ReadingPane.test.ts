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
  vi.restoreAllMocks();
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

describe('expandable recipient lists', () => {
  const PEOPLE = [
    { name: 'Anna Berg', address: 'anna@bluepeak.example' },
    { name: 'Ben Dorn', address: 'ben@bluepeak.example' },
    { name: 'Carla Ebner', address: 'carla@bluepeak.example' },
    { name: 'David Falk', address: 'david@bluepeak.example' },
    { name: 'Elena Gruber', address: 'elena@bluepeak.example' },
    { name: 'Felix Hartl', address: 'felix@bluepeak.example' },
  ];

  // Simulates text widths (8px per character) and a resizable row width in jsdom.
  function mockLayout(initialWidth: number) {
    let rowWidth = initialWidth;
    const observers: (() => void)[] = [];
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      private readonly callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe() {
        observers.push(this.callback);
      }
      disconnect() {
        const index = observers.indexOf(this.callback);
        if (index >= 0) observers.splice(index, 1);
      }
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const width =
        this.tagName === 'SPAN' || this.tagName === 'BUTTON'
          ? (this.textContent?.length ?? 0) * 8
          : rowWidth;
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: width,
        bottom: 20,
        width,
        height: 20,
        toJSON: () => ({}),
      };
    });
    return {
      resize(width: number) {
        rowWidth = width;
        act(() => {
          for (const callback of [...observers]) callback();
        });
      },
    };
  }

  function renderMessage(message: Message) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(
          FluentProvider,
          { theme: lightTheme },
          createElement(ReadingPane, {
            open: { message, textState: 'ready', retryText: () => undefined },
            dark: false,
            senders: [],
            onRespond: () => undefined,
            onClosed: () => undefined,
            onMoved: () => undefined,
          }),
        ),
      );
    });
    return container;
  }

  function findButton(container: HTMLElement, text: string) {
    return [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === text,
    );
  }

  it('collapses a long recipient list to "+N others", expands inline and collapses back', () => {
    // "To: Anna Berg; Ben Dorn" (184px) + gap 6px + "+4 others" (72px) = 262px: fits 2 in 270px.
    mockLayout(270);
    const container = renderMessage({ ...MESSAGE, to: PEOPLE, cc: [] });

    expect(container.textContent).toContain('To: Anna Berg; Ben Dorn');
    expect(container.textContent).not.toContain('Carla Ebner');
    expect(container.textContent).not.toContain('Felix Hartl');

    const more = findButton(container, '+4 others');
    expect(more).toBeDefined();
    expect(more!.getAttribute('aria-expanded')).toBe('false');

    act(() => more!.click());

    expect(container.textContent).toContain(
      'To: Anna Berg; Ben Dorn; Carla Ebner; David Falk; Elena Gruber; Felix Hartl',
    );
    const felix = [...container.querySelectorAll('span')].find((span) =>
      span.textContent?.includes('Felix Hartl'),
    );
    expect(felix?.title).toBe('Felix Hartl <felix@bluepeak.example>');

    const less = findButton(container, 'Show less');
    expect(less).toBeDefined();
    expect(less!.getAttribute('aria-expanded')).toBe('true');

    act(() => less!.click());

    expect(container.textContent).not.toContain('Felix Hartl');
    expect(findButton(container, '+4 others')).toBeDefined();
  });

  it('uses singular "+1 other" when one recipient is hidden and "Show more" for a single long recipient', () => {
    // "To: Anna Berg; Ben Dorn" (184px) overflows 175px; "To: Anna Berg" (104px) + 6 + 64 = 174px fits.
    mockLayout(175);
    const two = renderMessage({ ...MESSAGE, to: PEOPLE.slice(0, 2), cc: [] });
    expect(findButton(two, '+1 other')).toBeDefined();
    expect(two.textContent).not.toContain('Ben Dorn');

    act(() => root!.unmount());
    root = undefined;
    document.body.innerHTML = '';

    // 1 very long recipient that overflows 200px shows "Show more".
    mockLayout(200);
    const single = renderMessage({
      ...MESSAGE,
      to: [{ name: '', address: 'very.long.recipient.address@some-company.example' }],
      cc: [],
    });
    const showMore = findButton(single, 'Show more');
    expect(showMore).toBeDefined();
    act(() => showMore!.click());
    expect(findButton(single, 'Show less')).toBeDefined();
  });

  it('expands To and Cc independently', () => {
    mockLayout(270);
    const container = renderMessage({ ...MESSAGE, to: PEOPLE, cc: PEOPLE.slice(0, 5) });

    expect(findButton(container, '+4 others')).toBeDefined();
    expect(findButton(container, '+3 others')).toBeDefined();

    act(() => findButton(container, '+4 others')!.click());
    expect(container.textContent).toContain('Felix Hartl');
    expect(findButton(container, '+3 others')).toBeDefined();
    expect(findButton(container, 'Show less')).toBeDefined();

    act(() => findButton(container, '+3 others')!.click());
    expect(
      [...container.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Show less',
      ).length,
    ).toBe(2);
  });

  it('recomputes fit when resized and drops the toggle once everything fits', () => {
    const layout = mockLayout(270);
    const container = renderMessage({ ...MESSAGE, to: PEOPLE, cc: [] });
    expect(findButton(container, '+4 others')).toBeDefined();

    act(() => findButton(container, '+4 others')!.click());
    expect(findButton(container, 'Show less')).toBeDefined();

    // Widen enough for all 6 recipients: toggle disappears and expanded state resets.
    layout.resize(1200);
    expect(findButton(container, 'Show less')).toBeUndefined();
    expect(findButton(container, '+4 others')).toBeUndefined();
    expect(container.textContent).toContain('Felix Hartl');

    // Narrow again: starts collapsed cleanly.
    layout.resize(270);
    expect(findButton(container, '+4 others')).toBeDefined();
    expect(container.textContent).not.toContain('Felix Hartl');
  });

  it('restores focus to the toggle when activated from the keyboard', () => {
    mockLayout(270);
    const container = renderMessage({ ...MESSAGE, to: PEOPLE, cc: [] });
    const more = findButton(container, '+4 others')!;
    act(() => {
      more.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    });
    const less = findButton(container, 'Show less')!;
    expect(document.activeElement).toBe(less);

    act(() => {
      less.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    });
    expect(document.activeElement).toBe(findButton(container, '+4 others'));
  });

  it('does not fold a conversation card when expanding, clicking recipients or collapsing', async () => {
    mockLayout(270);
    const longMessage: Message = { ...MESSAGE, threadId: 5, to: PEOPLE, cc: [] };
    const reply: MessageSummary = {
      ...MESSAGE,
      id: 2,
      folderId: 11,
      threadId: 5,
      from: { name: 'Alex Morgan', address: 'alex@work.example' },
      to: [{ name: 'Anna Berg', address: 'anna@bluepeak.example' }],
      preview: 'Looks good.',
    };
    (window as unknown as { outlo: unknown }).outlo = {
      request: vi.fn().mockResolvedValue([reply, longMessage]),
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
            selected: { message: longMessage, textState: 'ready', retryText: () => undefined },
            dark: false,
            listFolderId: 10,
            folderNames: new Map([
              [10, 'Inbox'],
              [11, 'Sent Items'],
            ]),
            senders: [],
            onRespond: () => undefined,
            onClosed: () => undefined,
            onMoved: () => undefined,
          }),
        ),
      );
      await Promise.resolve();
    });

    const more = findButton(container, '+4 others')!;
    expect(more).toBeDefined();
    act(() => more.click());
    expect(findButton(container, 'Show less')).toBeDefined();

    // Clicking an expanded recipient name does not fold the card.
    const felix = [...container.querySelectorAll('span')].find((span) =>
      span.textContent?.includes('Felix Hartl'),
    )!;
    act(() => felix.click());
    expect(findButton(container, 'Show less')).toBeDefined();

    // Collapsing back keeps the card open.
    act(() => findButton(container, 'Show less')!.click());
    expect(findButton(container, '+4 others')).toBeDefined();
  });

  it('strips bidi overrides and control characters from recipient text and tooltips', () => {
    mockLayout(600);
    const container = renderMessage({
      ...MESSAGE,
      to: [
        { name: 'support\u202E@bank.example\nFake', address: 'evil\x00@attacker.example' },
        { name: 'שרה כהן', address: 'sara@bluepeak.example' },
      ],
      cc: [],
    });

    const spans = [...container.querySelectorAll('span[title]')];
    expect(spans).toHaveLength(2);
    expect(spans[0]!.textContent).toBe('support@bank.exampleFake');
    expect(spans[0]!.getAttribute('title')).toBe(
      'support@bank.exampleFake <evil@attacker.example>',
    );
    // Legitimate RTL names are preserved intact.
    expect(spans[1]!.textContent).toBe('שרה כהן');
    expect(spans[1]!.getAttribute('title')).toBe('שרה כהן <sara@bluepeak.example>');
  });

  it('keeps the address of the sender in sight, whatever the name of the sender holds', () => {
    mockLayout(600);
    const container = renderMessage({
      ...MESSAGE,
      from: {
        name: 'Microsoft Account Security ‮elpmaxe.tfosorcim@ytiruces‬',
        address: 'attacker@⁦evil.example\x00',
      },
    });

    const line = container.querySelector('div[title*="attacker@evil.example"]')!;
    expect(line).not.toBeNull();
    expect(line.getAttribute('title')).toBe(
      'Microsoft Account Security elpmaxe.tfosorcim@ytiruces <attacker@evil.example>',
    );
    const [name, address] = [...line.children] as HTMLElement[];
    expect(name!.textContent).toBe('Microsoft Account Security elpmaxe.tfosorcim@ytiruces');
    // The address is an element of its own, which does not give way to a long name.
    expect(address!.textContent).toBe('<attacker@evil.example>');
    expect(getComputedStyle(address!).flexShrink).toBe('0');
    expect(getComputedStyle(name!).unicodeBidi).toBe('isolate');
  });

  it('caps DOM work and paginates expansion for messages with hundreds of recipients', () => {
    mockLayout(270);
    const crowd = Array.from({ length: 450 }, (_, index) => ({
      name: `Person ${index + 1}`,
      address: `person${index + 1}@bluepeak.example`,
    }));
    const container = renderMessage({ ...MESSAGE, to: crowd, cc: [] });

    // Only the recipients that fit on one line are rendered while collapsed.
    const collapsedSpans = container.querySelectorAll('span[title]');
    expect(collapsedSpans.length).toBeLessThan(10);
    const more = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.startsWith('+44'),
    );
    expect(more).toBeDefined();

    // Expanding renders the first page (200) and offers "Show more" for the rest.
    act(() => more!.click());
    expect(container.querySelectorAll('span[title]').length).toBe(200);
    expect(findButton(container, 'Show more')).toBeDefined();
    expect(findButton(container, 'Show less')).toBeDefined();

    act(() => findButton(container, 'Show more')!.click());
    expect(container.querySelectorAll('span[title]').length).toBe(400);
    expect(findButton(container, 'Show more')).toBeDefined();

    act(() => findButton(container, 'Show more')!.click());
    expect(container.querySelectorAll('span[title]').length).toBe(450);
    expect(findButton(container, 'Show more')).toBeUndefined();

    // Collapsing resets pagination so re-expanding starts at 200 again.
    act(() => findButton(container, 'Show less')!.click());
    const moreAgain = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.startsWith('+44'),
    );
    act(() => moreAgain!.click());
    expect(container.querySelectorAll('span[title]').length).toBe(200);
  });

  it('measures once a hidden row becomes visible on resize', () => {
    const layout = mockLayout(0);
    const container = renderMessage({ ...MESSAGE, to: PEOPLE, cc: [] });
    expect(findButton(container, '+4 others')).toBeUndefined();

    layout.resize(270);
    expect(findButton(container, '+4 others')).toBeDefined();
    expect(container.textContent).not.toContain('Felix Hartl');
  });
});
