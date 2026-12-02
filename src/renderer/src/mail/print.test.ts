// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Attachment, Message } from '@shared/api';
import { formatFullDate } from './format';
import { printPage } from './print';

const PIXEL = 'data:image/png;base64,iVBORw0KGgo=';

function message(fields: Partial<Message> = {}): Message {
  return {
    id: 1,
    accountId: 1,
    folderId: 10,
    threadId: null,
    subject: 'Lunch <on Friday>',
    preview: 'See you',
    from: { name: 'Ada Lovelace', address: 'ada@x.example' },
    to: [
      { name: 'Charles', address: 'charles@x.example' },
      { name: '', address: 'mary@x.example' },
    ],
    cc: [],
    receivedAt: Date.UTC(2026, 10, 28, 9, 30),
    isRead: true,
    isFlagged: false,
    isFocused: true,
    hasAttachments: false,
    importance: 'normal',
    isDraft: false,
    categories: [],
    body: { contentType: 'html', content: '<p>See you <b>at noon</b></p>' },
    attachments: [],
    inlineImages: [],
    ...fields,
  };
}

const file = (name: string): Attachment => ({
  id: 7,
  name,
  contentType: 'application/pdf',
  size: 1000,
  isInline: false,
  contentId: null,
});

function print(...args: Parameters<typeof printPage>) {
  const page = printPage(...args)!;
  const document = new DOMParser().parseFromString(page, 'text/html');
  const header = document.body.firstElementChild as HTMLElement;
  return { page, document, header, lines: [...header.children].map((line) => line.textContent) };
}

describe('printing a message', () => {
  it('puts the header of Outlook above the text', () => {
    const { header, lines, document } = print(message(), null, [file('menu.pdf')]);
    expect(lines).toEqual([
      'Lunch <on Friday>',
      'From: Ada Lovelace <ada@x.example>',
      `Sent: ${formatFullDate(Date.UTC(2026, 10, 28, 9, 30))}`,
      'To: Charles <charles@x.example>; mary@x.example',
      'Attachments: menu.pdf',
    ]);
    expect(header.nextElementSibling?.outerHTML).toBe('<p>See you <b>at noon</b></p>');
    // The title names the print job, as text.
    expect(document.title).toBe('Lunch <on Friday>');
  });

  it('shows Cc, and leaves out what a message does not have', () => {
    const { lines } = print(
      message({ subject: '', cc: [{ name: 'Mary', address: 'Mary' }], to: [] }),
      null,
      [],
    );
    expect(lines).toEqual([
      '(No subject)',
      'From: Ada Lovelace <ada@x.example>',
      expect.stringMatching(/^Sent: /),
      'Cc: Mary',
    ]);
  });

  it('prints on white with dark text, whatever the theme', () => {
    const { page } = print(message({ body: { contentType: 'text', content: 'Plain' } }), null, []);
    expect(page).toContain('color-scheme: light');
    expect(page).toMatch(/body \{[^}]*color: #242424/);
    // The margins of the paper take the place of those of the pane.
    expect(page.indexOf('@page')).toBeGreaterThan(page.indexOf('padding: 12px 24px 24px'));
  });

  it('is as safe as the reading pane: nothing runs and nothing loads', () => {
    const { page, document } = print(
      message({
        subject: '</title><img src=x onerror=alert(1)>',
        from: { name: '<script>alert(1)</script>', address: 'x@x.example' },
        body: {
          contentType: 'html',
          content: '<script>alert(1)</script><img src="https://tracker.example/p.gif"><p>Hi</p>',
        },
      }),
      null,
      [],
    );
    expect(document.querySelectorAll('script')).toHaveLength(0);
    expect(document.querySelectorAll('[onerror]')).toHaveLength(0);
    expect(document.title).toBe('</title><img src=x onerror=alert(1)>');
    expect(page).not.toContain('tracker.example');
    expect(page).toContain("default-src 'none'");
  });

  it('brings the pictures from the internet the user chose to see, and those in the text', () => {
    const remote = 'https://pictures.example/cat.png';
    const html = `<img src="${remote}"><img src="cid:logo">`;
    const shown = message({
      body: { contentType: 'html', content: html },
      inlineImages: [{ contentId: 'logo', dataUrl: PIXEL }],
    });
    const blocked = print(shown, null, []).document;
    // A picture not loaded stays without its address, as in the reading pane.
    expect([...blocked.images].map((image) => image.getAttribute('src'))).toEqual([null, PIXEL]);
    const allowed = print(shown, { [remote]: PIXEL }, []).document;
    expect([...allowed.images].map((image) => image.getAttribute('src'))).toEqual([PIXEL, PIXEL]);
  });

  it('has nothing to print without the text', () => {
    expect(printPage(message({ body: null }), null, [])).toBeUndefined();
  });
});
